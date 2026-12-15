// ==UserScript==
// @name         Mypikpak Video & File Download
// @name:zh      Mypikpak视频与文件下载器
// @namespace    https://github.com/hugeWrongMistake/MypikpakVideoDownloader_direct
// @author       hugeWrongMistake
// @version      2026-12-15
// @description  A Tampermonkey script for downloading videos and files from mypikpak.
// @description:zh 从Mypikpak下载视频和文件的Tampermonkey脚本
// @match        https://mypikpak.com/s/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=mypikpak.com
// @grant        GM_registerMenuCommand
// @grant        GM_download
// @connect      *
// @downloadURL https://update.greasyfork.org/scripts/519817/Mypikpak%20Video%20Download.user.js
// @updateURL https://update.greasyfork.org/scripts/519817/Mypikpak%20Video%20Download.meta.js
// ==/UserScript==

(function() {
    'use strict';

    const DEFAULT_VIDEO_NAME = "download.mp4";
    const DEFAULT_FILE_NAME = "download.bin";
    const MIN_PREVIEW_DIMENSION = 128;
    const MAX_FILENAME_LENGTH = 200;
    const INVALID_FILENAME_PATTERN = /[\\/:*?"<>|\r\n\t]+/g;
    const LEADING_DOTS_PATTERN = /^\.+/;
    const FILE_EXTENSION_PATTERN = /\.[a-z0-9]{1,8}(?:$|\?)/i;
    const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "blob:"]);
    const activeDownloads = new Set();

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
            if (parsed.protocol !== "blob:" && parsed.href === window.location.href) {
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
            const rawSegment = parsed.pathname.split("/").pop() || "";
            const decoded = decodeURIComponent(rawSegment);
            if (!FILE_EXTENSION_PATTERN.test(decoded)) {
                return fallback;
            }
            return sanitizeFilename(decoded, fallback);
        } catch (err) {
            return fallback;
        }
    }

    function appendIndexToFilename(filename, index, total) {
        if (total <= 1) {
            return filename;
        }
        const dotIndex = filename.lastIndexOf(".");
        if (dotIndex <= 0) {
            return `${filename}_${index + 1}`;
        }
        return `${filename.slice(0, dotIndex)}_${index + 1}${filename.slice(dotIndex)}`;
    }

    function getFilename(fallback, silent) {
        const elements = document.getElementsByClassName("title");
        for (let i = 0; i < elements.length; i++) {
            const text = (elements[i].textContent || "").trim();
            if (text.indexOf(".") !== -1) {
                return sanitizeFilename(text, fallback);
            }
        }
        if (!silent) {
            alert("Can't find file name");
        }
        return fallback;
    }

    function downloadBlobUrl(url, filename) {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        anchor.rel = "noopener";
        anchor.style.display = "none";
        document.body.appendChild(anchor);
        try {
            anchor.click();
        } finally {
            document.body.removeChild(anchor);
            activeDownloads.delete(url);
        }
    }

    function triggerDownload(url, suggestedName) {
        if (!isValidDownloadUrl(url) || activeDownloads.has(url)) {
            return;
        }
        const inputName = prompt("Download?\n", suggestedName);
        if (!inputName || !inputName.trim()) {
            return;
        }
        const finalName = sanitizeFilename(inputName, suggestedName);
        activeDownloads.add(url);
        if (url.startsWith("blob:")) {
            downloadBlobUrl(url, finalName);
            return;
        }
        GM_download({
            url: url,
            name: finalName,
            saveAs: true,
            onload: function() {
                activeDownloads.delete(url);
            },
            onerror: function(err) {
                activeDownloads.delete(url);
                const reason = err && err.error ? err.error : "unknown error";
                alert("Download failed: " + reason);
            },
            ontimeout: function() {
                activeDownloads.delete(url);
                alert("Download timed out");
            }
        });
    }

    function findVideos(cb) {
        try {
            const videos = document.getElementsByTagName("video");
            const urls = [];
            for (let i = 0; i < videos.length; i++) {
                const src = videos[i].currentSrc || videos[i].src;
                if (isValidDownloadUrl(src) && urls.indexOf(src) === -1) {
                    urls.push(src);
                }
            }
            if (urls.length === 0) {
                alert("Can't find any Video Element");
                return;
            }
            const baseFilename = getFilename(DEFAULT_VIDEO_NAME, false);
            for (let i = 0; i < urls.length; i++) {
                cb(urls[i], appendIndexToFilename(baseFilename, i, urls.length));
            }
        } catch (err) {
            alert("Video detection error: " + (err && err.message ? err.message : "unknown"));
        }
    }

    function collectCandidateFileUrls() {
        const urls = new Set();
        const nodes = document.querySelectorAll("video, audio, source, a[download], a[href], img");
        for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            const tag = node.tagName;
            if (tag === "IMG") {
                const isPreviewSize = node.naturalWidth >= MIN_PREVIEW_DIMENSION || node.naturalHeight >= MIN_PREVIEW_DIMENSION;
                const imgSrc = node.currentSrc || node.src;
                if (isPreviewSize && isValidDownloadUrl(imgSrc)) {
                    urls.add(imgSrc);
                }
                continue;
            }
            if (tag === "A") {
                const href = node.href;
                if (isValidDownloadUrl(href) && (node.hasAttribute("download") || FILE_EXTENSION_PATTERN.test(href))) {
                    urls.add(href);
                }
                continue;
            }
            const mediaSrc = node.currentSrc || node.src;
            if (isValidDownloadUrl(mediaSrc)) {
                urls.add(mediaSrc);
            }
        }
        return Array.from(urls);
    }

    function findFiles(cb) {
        try {
            const urls = collectCandidateFileUrls();
            if (urls.length === 0) {
                alert("Can't find any downloadable files");
                return;
            }
            const pageTitleName = getFilename("", true);
            for (let i = 0; i < urls.length; i++) {
                const resolvedBase = pageTitleName || extractNameFromUrl(urls[i], DEFAULT_FILE_NAME);
                cb(urls[i], appendIndexToFilename(resolvedBase, i, urls.length));
            }
        } catch (err) {
            alert("File detection error: " + (err && err.message ? err.message : "unknown"));
        }
    }

    GM_registerMenuCommand("Detect Videos", function() {
        findVideos(triggerDownload);
    }, "d");

    GM_registerMenuCommand("Detect Files", function() {
        findFiles(triggerDownload);
    }, "f");
})();
