// ==UserScript==
// @name         Mypikpak Video, File & Archive Download
// @name:zh      Mypikpak Download
// @namespace    https://github.com/Reisaga/JavaScript/blob/main/mypikpak.js
// @author       Reisaga
// @version      2026-12-16
// @description  A Tampermonkey script for downloading videos, files, and archives from mypikpak.
// @description:zh Mypikpak Tampermonkey
// @match        https://mypikpak.com/*
// @match        https://*.mypikpak.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=mypikpak.com
// @grant        GM_registerMenuCommand
// @grant        GM_download
// @grant        GM_openInTab
// @grant        unsafeWindow
// @run-at       document-start
// @connect      *
// @downloadURL https://update.greasyfork.org/scripts/519817/Mypikpak%20Video%20Download.user.js
// @updateURL https://update.greasyfork.org/scripts/519817/Mypikpak%20Video%20Download.meta.js
// ==/UserScript==

(function() {
    'use strict';

    const DEFAULT_VIDEO_NAME = "download.mp4";
    const DEFAULT_FILE_NAME = "download.bin";
    const DEFAULT_ARCHIVE_NAME = "download.zip";
    const MIN_PREVIEW_DIMENSION = 128;
    const MAX_FILENAME_LENGTH = 200;
    const MAX_CAPTURED_ITEMS = 120;
    const MAX_JSON_DEPTH = 12;
    const MAX_VUE_NODES = 150;
    const LARGE_FILE_THRESHOLD_BYTES = 512 * 1024 * 1024;
    const PROBE_TIMEOUT_MS = 4000;
    const DOWNLOAD_STALL_TIMEOUT_MS = 20000;
    const ACTIVE_DOWNLOAD_TTL_MS = 30000;
    const LAZY_FETCH_WAIT_MS = 1400;
    const INVALID_FILENAME_PATTERN = /[\\/:*?"<>|\r\n\t]+/g;
    const LEADING_DOTS_PATTERN = /^\.+/;
    const FILE_NAME_PATTERN = /\.[a-z0-9]{1,8}$/i;
    const FILE_EXTENSION_PATTERN = /\.[a-z0-9]{1,8}(?:$|[?#])/i;
    const VIDEO_NAME_PATTERN = /\.(?:mp4|mkv|webm|mov|avi|flv|m4v|ts|wmv|3gp)$/i;
    const VIDEO_EXTENSION_PATTERN = /\.(?:mp4|mkv|webm|mov|avi|flv|m4v|ts|wmv|3gp)(?:$|[?#])/i;
    const ARCHIVE_NAME_PATTERN = /\.(?:zip|rar|7z|tar|gz|tgz|bz2|tbz2|xz|txz|zst|tzst|iso|cab|wim|dmg|lz|lzma|z\d{2}|r\d{2}|\d{3})$/i;
    const ARCHIVE_EXTENSION_PATTERN = /\.(?:zip|rar|7z|tar|gz|tgz|bz2|tbz2|xz|txz|zst|tzst|iso|cab|wim|dmg|lz|lzma|z\d{2}|r\d{2}|\d{3})(?:$|[?#])/i;
    const COMPOUND_EXT_PATTERN = /(\.(?:tar\.(?:gz|bz2|xz|zst)|part\d+\.rar|7z\.\d{3}|[a-z0-9]{1,8}))$/i;
    const DISPOSITION_FILENAME_PATTERN = /filename\*?=(?:UTF-8''|")?([^";\r\n]+)/i;
    const MIME_ARCHIVE_PATTERN = /(?:zip|rar|7z|tar|gzip|bzip2|xz|zstd|iso|cab|compressed|archive)/i;
    const MIME_VIDEO_PATTERN = /^video\//i;
    const DOWNLOAD_BTN_TEXT_PATTERN = /(?:download|下载|原文件)/i;
    const CDN_RESOURCE_PATTERN = /(?:mypikpak|pikpak).*(?:download|fid=|web_content)/i;
    const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "blob:"]);
    const NAME_QUERY_KEYS = ["filename", "file", "name", "title", "dl"];
    const DIRECT_URL_KEYS = ["web_content_link", "download_url", "file_url", "signed_url", "redirect_url", "url", "href"];
    const activeDownloads = new Map();
    const capturedVideos = new Map();
    const capturedArchives = new Map();
    const capturedFiles = new Map();
    const knownUrlSizes = new Map();
    const hookedXhrs = new WeakSet();

    function sanitizeFilename(rawName, fallback) {
        if (typeof rawName !== "string") {
            return fallback;
        }
        const cleaned = rawName
            .trim()
            .replace(LEADING_DOTS_PATTERN, "")
            .replace(INVALID_FILENAME_PATTERN, "_")
            .replace(/\s+/g, " ")
            .slice(0, MAX_FILENAME_LENGTH)
            .trim();
        return cleaned || fallback;
    }

    function isValidDownloadUrl(rawUrl) {
        if (typeof rawUrl !== "string" || !rawUrl.trim()) {
            return false;
        }
        try {
            const parsed = new URL(rawUrl, window.location.href);
            if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
                return false;
            }
            if (parsed.protocol !== "blob:" && parsed.origin === window.location.origin && parsed.pathname === window.location.pathname) {
                return false;
            }
            return true;
        } catch (err) {
            return false;
        }
    }

    function extractNameFromUrl(rawUrl, fallback) {
        try {
            const parsed = new URL(rawUrl, window.location.href);
            const disposition = parsed.searchParams.get("response-content-disposition") || "";
            const dispMatch = disposition.match(DISPOSITION_FILENAME_PATTERN);
            if (dispMatch && dispMatch[1]) {
                return sanitizeFilename(decodeURIComponent(dispMatch[1]), fallback);
            }
            for (let i = 0; i < NAME_QUERY_KEYS.length; i++) {
                const paramVal = parsed.searchParams.get(NAME_QUERY_KEYS[i]);
                if (paramVal && FILE_NAME_PATTERN.test(paramVal)) {
                    return sanitizeFilename(decodeURIComponent(paramVal), fallback);
                }
            }
            const rawSegment = parsed.pathname.split("/").pop() || "";
            const decoded = decodeURIComponent(rawSegment);
            if (FILE_NAME_PATTERN.test(decoded)) {
                return sanitizeFilename(decoded, fallback);
            }
            return fallback;
        } catch (err) {
            return fallback;
        }
    }

    function appendIndexToFilename(filename, index, total) {
        if (total <= 1) {
            return filename;
        }
        const match = filename.match(COMPOUND_EXT_PATTERN);
        if (!match || match.index <= 0) {
            return `${filename}_${index + 1}`;
        }
        return `${filename.slice(0, match.index)}_${index + 1}${match[1]}`;
    }

    function normalizeByteSize(rawSize) {
        if (typeof rawSize === "number" && Number.isFinite(rawSize) && rawSize > 0) {
            return rawSize;
        }
        if (typeof rawSize === "string" && rawSize.trim()) {
            const parsed = Number(rawSize);
            if (Number.isFinite(parsed) && parsed > 0) {
                return parsed;
            }
        }
        return 0;
    }

    function storeBoundedEntry(map, url, name) {
        if (!isValidDownloadUrl(url) || url.startsWith("blob:")) {
            return;
        }
        if (!map.has(url) && map.size >= MAX_CAPTURED_ITEMS) {
            const oldestKey = map.keys().next().value;
            map.delete(oldestKey);
        }
        const existing = map.get(url);
        if (!existing || (name && existing === "")) {
            map.set(url, name || existing || "");
        }
    }

    function recordUrlSize(url, byteSize) {
        const size = normalizeByteSize(byteSize);
        if (size <= 0 || !isValidDownloadUrl(url)) {
            return;
        }
        if (!knownUrlSizes.has(url) && knownUrlSizes.size >= MAX_CAPTURED_ITEMS * 2) {
            const oldestKey = knownUrlSizes.keys().next().value;
            knownUrlSizes.delete(oldestKey);
        }
        knownUrlSizes.set(url, size);
    }

    function recordCapturedAsset(url, rawName, hintKind, byteSize) {
        if (!isValidDownloadUrl(url) || url.startsWith("blob:")) {
            return;
        }
        recordUrlSize(url, byteSize);
        const resolvedName = sanitizeFilename(rawName || extractNameFromUrl(url, ""), "");
        const isArchive = hintKind === "archive"
            || (resolvedName !== "" && ARCHIVE_NAME_PATTERN.test(resolvedName))
            || ARCHIVE_EXTENSION_PATTERN.test(url);
        const isVideo = hintKind === "video"
            || (resolvedName !== "" && VIDEO_NAME_PATTERN.test(resolvedName))
            || VIDEO_EXTENSION_PATTERN.test(url);
        storeBoundedEntry(capturedFiles, url, resolvedName);
        if (isArchive) {
            storeBoundedEntry(capturedArchives, url, resolvedName);
        }
        if (isVideo) {
            storeBoundedEntry(capturedVideos, url, resolvedName);
        }
    }

    function detectNodeKind(node) {
        const mime = typeof node.mime_type === "string" ? node.mime_type : (typeof node.mimeType === "string" ? node.mimeType : "");
        if (mime && MIME_ARCHIVE_PATTERN.test(mime)) {
            return "archive";
        }
        if (mime && MIME_VIDEO_PATTERN.test(mime)) {
            return "video";
        }
        return "";
    }

    function resolveNodeName(node, inheritedName) {
        const candidates = [node.name, node.file_name, node.filename, node.media_name, node.title];
        for (let i = 0; i < candidates.length; i++) {
            if (typeof candidates[i] === "string" && candidates[i].indexOf(".") !== -1) {
                return candidates[i];
            }
        }
        return inheritedName;
    }

    function resolveNodeSize(node, inheritedSize) {
        const candidates = [node.size, node.file_size, node.fileSize, node.content_length];
        for (let i = 0; i < candidates.length; i++) {
            const size = normalizeByteSize(candidates[i]);
            if (size > 0) {
                return size;
            }
        }
        return inheritedSize;
    }

    function walkJsonPayload(node, inheritedName, inheritedSize, depth, visited) {
        if (!node || typeof node !== "object" || depth > MAX_JSON_DEPTH || visited.has(node)) {
            return;
        }
        visited.add(node);
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) {
                walkJsonPayload(node[i], inheritedName, inheritedSize, depth + 1, visited);
            }
            return;
        }
        const currentName = resolveNodeName(node, inheritedName);
        const currentSize = resolveNodeSize(node, inheritedSize);
        const nodeKind = detectNodeKind(node);
        for (let i = 0; i < DIRECT_URL_KEYS.length; i++) {
            const candidate = node[DIRECT_URL_KEYS[i]];
            if (typeof candidate === "string" && candidate.startsWith("http")) {
                if (DIRECT_URL_KEYS[i] !== "url" || currentName !== "" || nodeKind !== "" || FILE_EXTENSION_PATTERN.test(candidate)) {
                    recordCapturedAsset(candidate, currentName, nodeKind, currentSize);
                }
            }
        }
        if (node.links && typeof node.links === "object") {
            const linkKeys = Object.keys(node.links);
            for (let i = 0; i < linkKeys.length; i++) {
                const entry = node.links[linkKeys[i]];
                if (entry && typeof entry.url === "string") {
                    recordCapturedAsset(entry.url, currentName, nodeKind, resolveNodeSize(entry, currentSize));
                }
            }
        }
        if (Array.isArray(node.medias)) {
            for (let i = 0; i < node.medias.length; i++) {
                const media = node.medias[i];
                const mediaUrl = media && media.link && media.link.url;
                if (typeof mediaUrl === "string") {
                    recordCapturedAsset(mediaUrl, currentName, "video", resolveNodeSize(media, currentSize));
                }
            }
        }
        const keys = Object.keys(node);
        for (let i = 0; i < keys.length; i++) {
            const val = node[keys[i]];
            if (val && typeof val === "object") {
                walkJsonPayload(val, currentName, currentSize, depth + 1, visited);
            }
        }
    }

    function inspectJsonText(rawText) {
        if (typeof rawText !== "string" || rawText.length < 10) {
            return;
        }
        const trimmed = rawText.trim();
        if ((trimmed[0] !== "{" && trimmed[0] !== "[") || trimmed.indexOf("http") === -1) {
            return;
        }
        try {
            const parsed = JSON.parse(trimmed);
            walkJsonPayload(parsed, "", 0, 0, new WeakSet());
        } catch (err) {
            return;
        }
    }

    function installHooksOnTarget(targetWin) {
        if (!targetWin || targetWin.__mpkHooksInstalled) {
            return;
        }
        targetWin.__mpkHooksInstalled = true;
        if (typeof targetWin.fetch === "function") {
            const origFetch = targetWin.fetch;
            targetWin.fetch = function() {
                const pending = origFetch.apply(this, arguments);
                if (pending && typeof pending.then === "function") {
                    pending.then(function(response) {
                        if (response && typeof response.clone === "function") {
                            response.clone().text().then(inspectJsonText).catch(function() {});
                        }
                    }).catch(function() {});
                }
                return pending;
            };
        }
        if (targetWin.Response && targetWin.Response.prototype) {
            if (typeof targetWin.Response.prototype.json === "function") {
                const origJson = targetWin.Response.prototype.json;
                targetWin.Response.prototype.json = function() {
                    const pending = origJson.apply(this, arguments);
                    if (pending && typeof pending.then === "function") {
                        pending.then(function(data) {
                            try {
                                walkJsonPayload(data, "", 0, 0, new WeakSet());
                            } catch (err) {
                                return;
                            }
                        }).catch(function() {});
                    }
                    return pending;
                };
            }
            if (typeof targetWin.Response.prototype.text === "function") {
                const origText = targetWin.Response.prototype.text;
                targetWin.Response.prototype.text = function() {
                    const pending = origText.apply(this, arguments);
                    if (pending && typeof pending.then === "function") {
                        pending.then(inspectJsonText).catch(function() {});
                    }
                    return pending;
                };
            }
        }
        if (targetWin.XMLHttpRequest && targetWin.XMLHttpRequest.prototype) {
            const origSend = targetWin.XMLHttpRequest.prototype.send;
            targetWin.XMLHttpRequest.prototype.send = function() {
                if (!hookedXhrs.has(this)) {
                    hookedXhrs.add(this);
                    this.addEventListener("load", function() {
                        try {
                            if (this.responseType === "json" && this.response) {
                                walkJsonPayload(this.response, "", 0, 0, new WeakSet());
                            } else if (this.responseType === "" || this.responseType === "text") {
                                inspectJsonText(this.responseText);
                            }
                        } catch (err) {
                            return;
                        }
                    });
                }
                return origSend.apply(this, arguments);
            };
        }
        if (targetWin.HTMLAnchorElement && targetWin.HTMLAnchorElement.prototype) {
            const origClick = targetWin.HTMLAnchorElement.prototype.click;
            targetWin.HTMLAnchorElement.prototype.click = function() {
                try {
                    if (this.href && isValidDownloadUrl(this.href)) {
                        recordCapturedAsset(this.href, this.download || "", "", 0);
                    }
                } catch (err) {
                    return origClick.apply(this, arguments);
                }
                return origClick.apply(this, arguments);
            };
        }
        if (typeof targetWin.open === "function") {
            const origOpen = targetWin.open;
            targetWin.open = function(url) {
                try {
                    if (typeof url === "string" && isValidDownloadUrl(url)) {
                        recordCapturedAsset(url, "", "", 0);
                    }
                } catch (err) {
                    return origOpen.apply(this, arguments);
                }
                return origOpen.apply(this, arguments);
            };
        }
    }

    function installAllHooks() {
        installHooksOnTarget(window);
        if (typeof unsafeWindow !== "undefined" && unsafeWindow !== window) {
            installHooksOnTarget(unsafeWindow);
        }
    }

    function scanVueComponentState() {
        try {
            const visited = new WeakSet();
            const candidates = document.querySelectorAll("#app, [class*='file'], [class*='share'], [class*='detail'], [class*='list'], [class*='item']");
            const limit = Math.min(candidates.length, MAX_VUE_NODES);
            for (let i = 0; i < limit; i++) {
                const el = candidates[i];
                const instance = el.__vueParentComponent || el.__vue__;
                if (!instance || typeof instance !== "object") {
                    continue;
                }
                const scopes = [instance.setupState, instance.ctx, instance.data, instance.props, instance.$data, instance.$props];
                for (let j = 0; j < scopes.length; j++) {
                    if (scopes[j] && typeof scopes[j] === "object") {
                        walkJsonPayload(scopes[j], "", 0, 0, visited);
                    }
                }
            }
        } catch (err) {
            return;
        }
    }

    function scanPerformanceEntries() {
        try {
            if (!window.performance || typeof window.performance.getEntriesByType !== "function") {
                return;
            }
            const entries = window.performance.getEntriesByType("resource");
            for (let i = 0; i < entries.length; i++) {
                const entry = entries[i];
                const name = entry && entry.name;
                if (typeof name === "string" && CDN_RESOURCE_PATTERN.test(name) && isValidDownloadUrl(name)) {
                    recordCapturedAsset(name, "", "", entry.encodedBodySize || entry.transferSize || 0);
                }
            }
        } catch (err) {
            return;
        }
    }

    function harvestRuntimeState() {
        scanVueComponentState();
        scanPerformanceEntries();
    }

    function collectRoots() {
        const roots = [document];
        const stack = [document.documentElement];
        while (stack.length > 0) {
            const el = stack.pop();
            if (!el) {
                continue;
            }
            if (el.shadowRoot) {
                roots.push(el.shadowRoot);
                stack.push(el.shadowRoot);
            }
            const children = el.children;
            if (children) {
                for (let i = 0; i < children.length; i++) {
                    stack.push(children[i]);
                }
            }
        }
        return roots;
    }

    function queryAllDeep(selector) {
        const results = [];
        const roots = collectRoots();
        for (let i = 0; i < roots.length; i++) {
            const found = roots[i].querySelectorAll(selector);
            for (let j = 0; j < found.length; j++) {
                results.push(found[j]);
            }
        }
        return results;
    }

    function getFilename(fallback, silent) {
        const elements = queryAllDeep(".title, [class*='title'], [class*='name'], [title]");
        for (let i = 0; i < elements.length; i++) {
            const text = (elements[i].getAttribute("title") || elements[i].textContent || "").trim();
            if (FILE_NAME_PATTERN.test(text) && text.length <= MAX_FILENAME_LENGTH) {
                return sanitizeFilename(text, fallback);
            }
        }
        if (!silent) {
            alert("Can't find file name");
        }
        return fallback;
    }

    function getNodeCandidateUrl(node) {
        if (node.tagName === "A") {
            return node.href || "";
        }
        return node.getAttribute("data-download-url")
            || node.getAttribute("data-url")
            || node.getAttribute("data-href")
            || node.getAttribute("data-src")
            || "";
    }

    function triggerSinglePageDownloadButton() {
        const buttons = queryAllDeep("button, [role='button'], [class*='download']");
        const visibleMatches = [];
        for (let i = 0; i < buttons.length; i++) {
            const btn = buttons[i];
            if (btn.disabled || btn.getAttribute("aria-disabled") === "true") {
                continue;
            }
            const rect = btn.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) {
                continue;
            }
            const label = `${btn.textContent || ""} ${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("title") || ""}`.trim();
            if (DOWNLOAD_BTN_TEXT_PATTERN.test(label) && label.length <= 40) {
                visibleMatches.push(btn);
            }
        }
        if (visibleMatches.length === 1) {
            visibleMatches[0].click();
            return true;
        }
        return false;
    }

    function isDownloadLocked(url) {
        const startedAt = activeDownloads.get(url);
        if (!startedAt) {
            return false;
        }
        if (Date.now() - startedAt > ACTIVE_DOWNLOAD_TTL_MS) {
            activeDownloads.delete(url);
            return false;
        }
        return true;
    }

    function triggerNativeStreamDownload(url, filename) {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        anchor.target = "_blank";
        anchor.rel = "noreferrer noopener";
        anchor.style.display = "none";
        document.body.appendChild(anchor);
        try {
            anchor.click();
        } catch (err) {
            if (typeof GM_openInTab === "function") {
                GM_openInTab(url, { active: false, insert: true });
            } else {
                window.open(url, "_blank", "noreferrer,noopener");
            }
        } finally {
            document.body.removeChild(anchor);
            activeDownloads.delete(url);
        }
    }

    function probeUrlByteSize(url) {
        const cached = knownUrlSizes.get(url) || 0;
        if (cached > 0) {
            return Promise.resolve(cached);
        }
        if (typeof fetch !== "function") {
            return Promise.resolve(0);
        }
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        const timerId = controller ? setTimeout(function() {
            controller.abort();
        }, PROBE_TIMEOUT_MS) : 0;
        return fetch(url, {
            method: "HEAD",
            credentials: "omit",
            signal: controller ? controller.signal : undefined
        }).then(function(response) {
            if (timerId) {
                clearTimeout(timerId);
            }
            const contentLength = normalizeByteSize(response.headers && response.headers.get("content-length"));
            if (contentLength > 0) {
                recordUrlSize(url, contentLength);
            }
            return contentLength;
        }).catch(function() {
            if (timerId) {
                clearTimeout(timerId);
            }
            return 0;
        });
    }

    function startManagedDownload(url, finalName) {
        let handedOff = false;
        let dlControl = null;
        let stallTimer = null;

        function clearStallTimer() {
            if (stallTimer) {
                clearTimeout(stallTimer);
                stallTimer = null;
            }
        }

        function handoffToNativeStream() {
            if (handedOff) {
                return;
            }
            handedOff = true;
            clearStallTimer();
            if (dlControl && typeof dlControl.abort === "function") {
                try {
                    dlControl.abort();
                } catch (err) {
                    return;
                }
            }
            triggerNativeStreamDownload(url, finalName);
        }

        function resetStallTimer() {
            clearStallTimer();
            stallTimer = setTimeout(handoffToNativeStream, DOWNLOAD_STALL_TIMEOUT_MS);
        }

        resetStallTimer();
        try {
            dlControl = GM_download({
                url: url,
                name: finalName,
                saveAs: true,
                onprogress: function(progress) {
                    if (handedOff) {
                        return;
                    }
                    resetStallTimer();
                    const totalBytes = normalizeByteSize(progress && (progress.total || progress.totalSize));
                    if (totalBytes >= LARGE_FILE_THRESHOLD_BYTES) {
                        recordUrlSize(url, totalBytes);
                        handoffToNativeStream();
                    }
                },
                onload: function() {
                    clearStallTimer();
                    activeDownloads.delete(url);
                },
                onerror: handoffToNativeStream,
                ontimeout: handoffToNativeStream
            });
        } catch (err) {
            handoffToNativeStream();
        }
    }

    function triggerDownload(url, suggestedName) {
        if (!isValidDownloadUrl(url) || isDownloadLocked(url)) {
            return;
        }
        if (url.startsWith("blob:")) {
            alert("This video uses a streaming blob URL that cannot be saved directly. Play or click Download on the file first, then retry.");
            return;
        }
        const inputName = prompt("Download?\n", suggestedName);
        if (!inputName || !inputName.trim()) {
            return;
        }
        const finalName = sanitizeFilename(inputName, suggestedName);
        activeDownloads.set(url, Date.now());
        probeUrlByteSize(url).then(function(byteSize) {
            if (byteSize >= LARGE_FILE_THRESHOLD_BYTES) {
                triggerNativeStreamDownload(url, finalName);
                return;
            }
            startManagedDownload(url, finalName);
        });
    }

    function findVideos(cb) {
        try {
            harvestRuntimeState();
            const entries = new Map();
            let sawBlobOnly = false;
            capturedVideos.forEach(function(name, url) {
                entries.set(url, name);
            });
            const mediaNodes = queryAllDeep("video, video source");
            for (let i = 0; i < mediaNodes.length; i++) {
                const src = mediaNodes[i].currentSrc || mediaNodes[i].src || "";
                if (!isValidDownloadUrl(src)) {
                    continue;
                }
                if (src.startsWith("blob:")) {
                    sawBlobOnly = true;
                    continue;
                }
                if (!entries.has(src)) {
                    entries.set(src, "");
                }
            }
            if (entries.size === 0) {
                alert(sawBlobOnly
                    ? "Video is using a protected MSE stream. Click Download on the page once so the direct link can be captured, then retry."
                    : "Can't find any Video Element");
                return;
            }
            const pageTitleName = getFilename(DEFAULT_VIDEO_NAME, true);
            let idx = 0;
            const total = entries.size;
            entries.forEach(function(capturedName, url) {
                const base = capturedName || extractNameFromUrl(url, pageTitleName);
                cb(url, appendIndexToFilename(base, idx, total));
                idx++;
            });
        } catch (err) {
            alert("Video detection error: " + (err && err.message ? err.message : "unknown"));
        }
    }

    function collectCandidateFileUrls() {
        const urls = new Set();
        const nodes = queryAllDeep("video, audio, source, a[download], a[href], img, [data-download-url], [data-url], [data-href]");
        for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            const tag = node.tagName;
            if (tag === "IMG") {
                const isPreviewSize = node.naturalWidth >= MIN_PREVIEW_DIMENSION || node.naturalHeight >= MIN_PREVIEW_DIMENSION;
                const imgSrc = node.currentSrc || node.src;
                if (isPreviewSize && isValidDownloadUrl(imgSrc) && !imgSrc.startsWith("blob:")) {
                    urls.add(imgSrc);
                }
                continue;
            }
            if (tag === "VIDEO" || tag === "AUDIO" || tag === "SOURCE") {
                const mediaSrc = node.currentSrc || node.src;
                if (isValidDownloadUrl(mediaSrc) && !mediaSrc.startsWith("blob:")) {
                    urls.add(mediaSrc);
                }
                continue;
            }
            const candidateUrl = getNodeCandidateUrl(node);
            if (!isValidDownloadUrl(candidateUrl) || candidateUrl.startsWith("blob:")) {
                continue;
            }
            const extractedName = extractNameFromUrl(candidateUrl, "");
            if (node.hasAttribute("download") || FILE_EXTENSION_PATTERN.test(candidateUrl) || extractedName !== "") {
                urls.add(candidateUrl);
            }
        }
        return Array.from(urls);
    }

    function collectFileEntries() {
        harvestRuntimeState();
        const entries = new Map();
        capturedFiles.forEach(function(name, url) {
            entries.set(url, name);
        });
        const domUrls = collectCandidateFileUrls();
        for (let i = 0; i < domUrls.length; i++) {
            if (!entries.has(domUrls[i])) {
                entries.set(domUrls[i], "");
            }
        }
        return entries;
    }

    function dispatchEntries(entries, fallbackName, cb) {
        const pageTitleName = getFilename("", true);
        let idx = 0;
        const total = entries.size;
        entries.forEach(function(capturedName, url) {
            const base = capturedName || pageTitleName || extractNameFromUrl(url, fallbackName);
            cb(url, appendIndexToFilename(base, idx, total));
            idx++;
        });
    }

    function findFiles(cb, isRetry) {
        try {
            const entries = collectFileEntries();
            if (entries.size === 0) {
                if (!isRetry && triggerSinglePageDownloadButton()) {
                    setTimeout(function() {
                        findFiles(cb, true);
                    }, LAZY_FETCH_WAIT_MS);
                    return;
                }
                alert("Can't find any downloadable files. Select or click Download on the file in Mypikpak first, then run Detect Files again.");
                return;
            }
            dispatchEntries(entries, DEFAULT_FILE_NAME, cb);
        } catch (err) {
            alert("File detection error: " + (err && err.message ? err.message : "unknown"));
        }
    }

    function collectCandidateArchiveUrls(hasArchiveTitle) {
        const urls = new Set();
        const fallbackUrls = new Set();
        const nodes = queryAllDeep("a[href], a[download], [data-download-url], [data-url], [data-href], [data-src]");
        for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            const candidateUrl = getNodeCandidateUrl(node);
            if (!isValidDownloadUrl(candidateUrl) || candidateUrl.startsWith("blob:")) {
                continue;
            }
            const downloadAttr = node.getAttribute("download") || "";
            const labelText = (node.textContent || "").trim();
            const extractedName = extractNameFromUrl(candidateUrl, "");
            if (ARCHIVE_EXTENSION_PATTERN.test(candidateUrl)
                || ARCHIVE_NAME_PATTERN.test(downloadAttr)
                || ARCHIVE_NAME_PATTERN.test(labelText)
                || ARCHIVE_NAME_PATTERN.test(extractedName)) {
                urls.add(candidateUrl);
                continue;
            }
            if (hasArchiveTitle && (node.hasAttribute("download") || node.hasAttribute("data-download-url") || node.hasAttribute("data-url"))) {
                fallbackUrls.add(candidateUrl);
            }
        }
        return urls.size > 0 ? Array.from(urls) : Array.from(fallbackUrls);
    }

    function collectArchiveEntries(hasArchiveTitle) {
        harvestRuntimeState();
        const entries = new Map();
        capturedArchives.forEach(function(name, url) {
            entries.set(url, name);
        });
        if (entries.size === 0 && hasArchiveTitle) {
            capturedFiles.forEach(function(name, url) {
                if (!name || ARCHIVE_NAME_PATTERN.test(name)) {
                    entries.set(url, name);
                }
            });
        }
        const domUrls = collectCandidateArchiveUrls(hasArchiveTitle);
        for (let i = 0; i < domUrls.length; i++) {
            if (!entries.has(domUrls[i])) {
                entries.set(domUrls[i], "");
            }
        }
        return entries;
    }

    function findArchives(cb, isRetry) {
        try {
            const pageTitleName = getFilename("", true);
            const hasArchiveTitle = ARCHIVE_NAME_PATTERN.test(pageTitleName);
            const entries = collectArchiveEntries(hasArchiveTitle);
            if (entries.size === 0) {
                if (!isRetry && triggerSinglePageDownloadButton()) {
                    setTimeout(function() {
                        findArchives(cb, true);
                    }, LAZY_FETCH_WAIT_MS);
                    return;
                }
                alert("Can't find any archive files (.zip/.rar/.7z). Open or click Download on the archive in Mypikpak first, then run Detect Archives again.");
                return;
            }
            let idx = 0;
            const total = entries.size;
            entries.forEach(function(capturedName, url) {
                const base = capturedName || (hasArchiveTitle ? pageTitleName : extractNameFromUrl(url, DEFAULT_ARCHIVE_NAME));
                cb(url, appendIndexToFilename(base, idx, total));
                idx++;
            });
        } catch (err) {
            alert("Archive detection error: " + (err && err.message ? err.message : "unknown"));
        }
    }

    installAllHooks();

    GM_registerMenuCommand("Detect Videos", function() {
        findVideos(triggerDownload);
    }, "d");

    GM_registerMenuCommand("Detect Files", function() {
        findFiles(triggerDownload);
    }, "f");

    GM_registerMenuCommand("Detect Archives", function() {
        findArchives(triggerDownload);
    }, "a");
})();
