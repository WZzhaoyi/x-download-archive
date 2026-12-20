// ==UserScript==
// @name              X Download Archive
// @name:zh-CN        X 下载存档器
// @namespace         https://github.com/WZzhaoyi
// @version           0.2.1
// @description       One-click archive of any tweet on X / Twitter — text + structured metadata.json + original media, bundled into ZIP.
// @description:zh-CN 一键归档 X / Twitter 推文：文本 + 结构化 metadata.json + 原始媒体，打包 zip 下载。
// @author            wzzhaoyi <wzzhaoyi@outlook.com>
// @license           GPL-3.0
// @homepageURL       https://github.com/WZzhaoyi/x-download-archive
// @supportURL        https://github.com/WZzhaoyi/x-download-archive/issues
// @match             https://twitter.com/*
// @match             https://x.com/*
// @icon              https://raw.githubusercontent.com/AlttiRi/twitter-click-and-save/master/x-icon-with-button.png
// @grant             none
// @run-at            document-end
// @require           https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js
// ==/UserScript==
//
//   Built on patterns and proven-good details from twitter-click-and-save
//   by AlttiRi — many thanks to the original author: https://github.com/AlttiRi/twitter-click-and-save
//

"use strict";

// ---------------------------------------------------------------------- Config

const CONFIG = {
    SCRIPT_VERSION: "0.2.1",
    GRAPHQL_QUERY_ID: "zAz9764BcLZOJ0JU2wrd1A", // TweetResultByRestId
    GUEST_BEARER:
        "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D" +
        "1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA",
    SCAN_THROTTLE_MS: 250,
    API_CACHE_SIZE: 16,
    BUTTON_CLASS: "xda-btn",
    PHOTO_FALLBACK_SIZES: ["orig", "4096x4096", "large", "medium", "small"],
    QUEUE_DELAY_MS: 250,
};

const LS_KEYS = {
    history:  "x-download-archive/history",
    settings: "x-download-archive/settings",
    debug:    "x-download-archive/debug",
};

const SITE_NAME = location.hostname.replace(".com", ""); // "x" | "twitter"

// ---------------------------------------------------------------------- Logger

const log = (() => {
    let enabled = false;
    try { enabled = Boolean(JSON.parse(localStorage.getItem(LS_KEYS.debug))); } catch {}
    const tag = "[xda]";
    return {
        debug: (...a) => enabled && console.log(tag, ...a),
        info:  (...a) => console.log(tag, ...a),
        warn:  (...a) => console.warn(tag, ...a),
        error: (...a) => console.error(tag, ...a),
    };
})();

// --------------------------------------------------------------------- Storage

const Storage = {
    get(key, fallback) {
        try {
            const raw = localStorage.getItem(key);
            return raw === null ? fallback : JSON.parse(raw);
        } catch (err) {
            log.warn("Storage.get failed", key, err);
            return fallback;
        }
    },
    set(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); }
        catch (err) { log.warn("Storage.set failed", key, err); }
    },
};

const Settings = (() => {
    const defaults = { firefoxFix: true };
    let cache = null;
    return {
        all() {
            if (!cache) cache = { ...defaults, ...Storage.get(LS_KEYS.settings, {}) };
            return cache;
        },
        update(partial) {
            cache = { ...this.all(), ...partial };
            Storage.set(LS_KEYS.settings, cache);
        },
    };
})();

const History = (() => {
    let cache = null;
    function load() {
        if (cache) return cache;
        const arr = Storage.get(LS_KEYS.history, []);
        cache = new Set(Array.isArray(arr) ? arr : []);
        return cache;
    }
    return {
        has(tweetId) { return load().has(tweetId); },
        add(tweetId) {
            const set = load();
            if (set.has(tweetId)) return;
            set.add(tweetId);
            Storage.set(LS_KEYS.history, [...set]);
        },
    };
})();

// ----------------------------------------- fetch (Firefox tracking-protection)

const ufetch = (() => {
    const isFFContext = typeof wrappedJSObject === "object" && wrappedJSObject !== null;
    if (Settings.all().firefoxFix && isFFContext && typeof wrappedJSObject.fetch === "function") {
        return (resource, init = {}) => {
            if (init.headers instanceof Headers) {
                init.headers = Object.fromEntries(init.headers.entries());
            }
            return wrappedJSObject.fetch(cloneInto(resource, document), cloneInto(init, document));
        };
    }
    return globalThis.fetch.bind(globalThis);
})();

function getCookie(name) {
    return document.cookie.match(new RegExp(`(?<=${name}=)[^;]+`))?.[0] ?? "";
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function throttle(fn, ms) {
    let scheduled = false, lastArgs;
    return function (...args) {
        lastArgs = args;
        if (scheduled) return;
        scheduled = true;
        setTimeout(() => { scheduled = false; fn.apply(this, lastArgs); }, ms);
    };
}

/**
 * Sanitise a string for safe use as a file or directory name across
 * Windows / macOS / Linux.
 */
function sanitizeFilename(name, { maxLen = 80, fallback = "untitled" } = {}) {
    if (typeof name !== "string") name = String(name ?? "");
    let s = name
        .replace(/[\x00-\x1f<>:"/\\|?*]/g, "_")
        .replace(/^\s+|[\s.]+$/g, "");
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(s)) {
        s += "_";
    }
    if ([...s].length > maxLen) {
        s = [...s].slice(0, maxLen).join("");
    }
    return s || fallback;
}

// ============================================================================
//  Twitter API
// ============================================================================

const Api = (() => {
    const cache = new Map();

    function buildEndpoint(tweetId) {
        const variables = {
            tweetId,
            withCommunity: false,
            includePromotedContent: false,
            withVoice: false,
        };
        // Feature flags lifted from the live web client; needed for the
        // GraphQL endpoint to accept the request and return long-form text.
        const features = {
            "creator_subscriptions_tweet_preview_api_enabled": true,
            "premium_content_api_read_enabled": false,
            "communities_web_enable_tweet_community_results_fetch": true,
            "c9s_tweet_anatomy_moderator_badge_enabled": true,
            "responsive_web_grok_analyze_button_fetch_trends_enabled": false,
            "responsive_web_grok_analyze_post_followups_enabled": false,
            "responsive_web_jetfuel_frame": false,
            "responsive_web_grok_share_attachment_enabled": true,
            "articles_preview_enabled": true,
            "responsive_web_edit_tweet_api_enabled": true,
            "graphql_is_translatable_rweb_tweet_is_translatable_enabled": true,
            "view_counts_everywhere_api_enabled": true,
            "longform_notetweets_consumption_enabled": true,
            "responsive_web_twitter_article_tweet_consumption_enabled": true,
            "tweet_awards_web_tipping_enabled": false,
            "responsive_web_grok_show_grok_translated_post": false,
            "responsive_web_grok_analysis_button_from_backend": false,
            "creator_subscriptions_quote_tweet_preview_enabled": false,
            "freedom_of_speech_not_reach_fetch_enabled": true,
            "standardized_nudges_misinfo": true,
            "tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled": true,
            "longform_notetweets_rich_text_read_enabled": true,
            "longform_notetweets_inline_media_enabled": true,
            "profile_label_improvements_pcf_label_in_post_enabled": true,
            "rweb_tipjar_consumption_enabled": true,
            "verified_phone_label_enabled": false,
            "responsive_web_grok_image_annotation_enabled": true,
            "responsive_web_graphql_skip_user_profile_image_extensions_enabled": false,
            "responsive_web_graphql_timeline_navigation_enabled": true,
            "responsive_web_enhance_cards_enabled": false,
        };
        const fieldToggles = {
            withArticleRichContentState: true,
            withArticlePlainText: false,
            withGrokAnalyze: false,
            withDisallowedReplyControls: false,
        };
        const url = new URL(
            `https://${SITE_NAME}.com/i/api/graphql/${CONFIG.GRAPHQL_QUERY_ID}/TweetResultByRestId`
        );
        url.searchParams.set("variables", JSON.stringify(variables));
        url.searchParams.set("features", JSON.stringify(features));
        url.searchParams.set("fieldToggles", JSON.stringify(fieldToggles));
        return url.toString();
    }

    function authHeaders() {
        const h = new Headers({
            authorization: CONFIG.GUEST_BEARER,
            "x-csrf-token": getCookie("ct0"),
            "x-twitter-client-language": "en",
            "x-twitter-active-user": "yes",
            "content-type": "application/json",
        });
        const guest = getCookie("gt");
        if (guest) h.append("x-guest-token", guest);
        else       h.append("x-twitter-auth-type", "OAuth2Session");
        return h;
    }

    async function fetchTweet(tweetId) {
        if (cache.has(tweetId)) return cache.get(tweetId);
        const url = buildEndpoint(tweetId);
        log.debug("api fetch", tweetId);
        const response = await ufetch(url, { headers: authHeaders() });
        if (!response.ok) {
            throw new Error(`Twitter API HTTP ${response.status}`);
        }
        const json = await response.json();
        if (Array.isArray(json?.errors) && json.errors.length) {
            throw new Error("Twitter API: " + json.errors.map(e => e.message).join("; "));
        }
        if (cache.size >= CONFIG.API_CACHE_SIZE) {
            cache.delete(cache.keys().next().value);
        }
        cache.set(tweetId, json);
        return json;
    }

    function unwrap(result) {
        if (result?.__typename === "TweetWithVisibilityResults" && result.tweet) {
            return result.tweet;
        }
        if (result?.__typename === "TweetTombstone") {
            throw new Error("Tweet is unavailable (tombstone).");
        }
        return result;
    }

    function parseRoot(json) {
        const wrapped = json?.data?.tweetResult?.result;
        if (!wrapped) throw new Error("Twitter API response missing tweetResult.");
        const tweetResult = unwrap(wrapped);
        const tweetLegacy = tweetResult?.legacy;
        const tweetUser   = tweetResult?.core?.user_results?.result;
        if (!tweetLegacy || !tweetUser) {
            throw new Error("Twitter API response missing tweet legacy/user.");
        }
        return { tweetResult, tweetLegacy, tweetUser };
    }

    return { fetchTweet, parseRoot, unwrap };
})();

// ============================================================================
//  Media
// ============================================================================

const Media = (() => {
    /**
     * Normalised media descriptor used downstream:
     *   {
     *     kind: "photo" | "video",
     *     url: string,             // best-quality download URL
     *     previewUrl: string,
     *     width: number | null,
     *     height: number | null,
     *     durationMs?: number,     // video only
     *     bitrate?: number,        // video only
     *   }
     */
    function extract(parsed) {
        const sources = parsed.tweetLegacy?.extended_entities?.media ?? [];
        const out = [];
        for (const m of sources) {
            const orig = m.original_info ?? {};
            const base = {
                previewUrl: m.media_url_https,
                width:  orig.width  ?? null,
                height: orig.height ?? null,
            };
            if (m.video_info) {
                const variants = m.video_info.variants
                    .filter(v => typeof v.bitrate === "number")
                    .sort((a, b) => b.bitrate - a.bitrate);
                if (!variants.length) {
                    log.warn("video has no usable variants", m);
                    continue;
                }
                out.push({
                    kind: "video",
                    ...base,
                    url: variants[0].url,
                    bitrate: variants[0].bitrate,
                    durationMs: m.video_info.duration_millis ?? null,
                });
            } else {
                out.push({
                    kind: "photo",
                    ...base,
                    url: _normalizePhotoUrl(m.media_url_https),
                });
            }
        }
        return out;
    }

    function _normalizePhotoUrl(rawUrl) {
        if (rawUrl.includes("?format=")) return rawUrl;
        const dot = rawUrl.lastIndexOf(".");
        if (dot === -1) return rawUrl;
        const base = rawUrl.slice(0, dot);
        const ext  = rawUrl.slice(dot + 1);
        return `${base}?format=${ext}&name=orig`;
    }

    /**
     * Fetches a single media item, returning `{ blob, extension, sourceUrl, fallbackUsed }`.
     * Throws if no fallback works.
     *
     * For photos, walks the size fallback chain (orig → 4096 → large → ...) and
     * also retries `format=jpg` 404s as `format=png`.
     */
    async function download(mediaItem, onProgress) {
        if (mediaItem.kind === "video") {
            const { blob, extension } = await _fetchBlob(mediaItem.url, onProgress);
            return { blob, extension: extension || "mp4", sourceUrl: mediaItem.url, fallbackUsed: null };
        }
        return _downloadPhotoWithFallback(mediaItem, onProgress);
    }

    async function _downloadPhotoWithFallback(mediaItem, onProgress) {
        const tried = [];
        for (const size of CONFIG.PHOTO_FALLBACK_SIZES) {
            const variants = _photoVariantUrls(mediaItem.url, size);
            for (const variantUrl of variants) {
                tried.push(variantUrl);
                try {
                    const r = await _fetchBlob(variantUrl, onProgress);
                    if (r.status !== 404 && r.blob.size > 0) {
                        return {
                            blob: r.blob,
                            extension: r.extension || "jpg",
                            sourceUrl: variantUrl,
                            fallbackUsed: size === "orig" ? null : size,
                        };
                    }
                } catch (err) {
                    log.debug("photo variant failed", variantUrl, err.message);
                }
            }
        }
        throw new Error(`All photo fallbacks failed (tried ${tried.length}).`);
    }

    function _photoVariantUrls(baseUrl, size) {
        const out = [];
        const u = new URL(baseUrl);
        u.searchParams.set("name", size);
        // Twitter rejects webp on some accounts; jpg is the safe baseline.
        if (u.searchParams.get("format") === "webp") {
            u.searchParams.set("format", "jpg");
        }
        out.push(u.toString());
        // Some images uploaded as PNG return 404 on `format=jpg&name=orig`;
        // the working URL is `format=png` instead. Try both for `orig`.
        if (size === "orig" && u.searchParams.get("format") === "jpg") {
            const alt = new URL(u);
            alt.searchParams.set("format", "png");
            out.push(alt.toString());
        }
        return out;
    }

    async function _fetchBlob(url, onProgress) {
        const response = await ufetch(url);
        const status = response.status;
        const contentType = response.headers.get("content-type") || "";
        const extension = _extensionFromContentType(contentType) || _extensionFromUrl(url);

        if (status >= 400) {
            // Drain so the connection can be reused.
            try { await response.blob(); } catch {}
            return { blob: new Blob(), extension, status };
        }

        const blob = onProgress
            ? await _streamWithProgress(response, onProgress)
            : await response.blob();
        return { blob, extension, status };
    }

    async function _streamWithProgress(response, onProgress) {
        const total = parseInt(response.headers.get("content-length") || "0", 10) || 0;
        const reader = response.body?.getReader?.();
        if (!reader) return response.blob();
        const chunks = [];
        let received = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            received += value.length;
            try { onProgress({ loaded: received, total }); } catch {}
        }
        return new Blob(chunks);
    }

    function _extensionFromContentType(ct) {
        const m = ct.match(/^(?:image|video)\/([^;]+)/i);
        if (!m) return "";
        const ext = m[1].trim().toLowerCase();
        return ext === "jpeg" ? "jpg" : ext === "quicktime" ? "mov" : ext;
    }

    function _extensionFromUrl(url) {
        try {
            const fmt = new URL(url).searchParams.get("format");
            if (fmt) return fmt === "webp" ? "jpg" : fmt;
        } catch {}
        const m = url.match(/\.([a-zA-Z0-9]{2,5})(?:[?#]|$)/);
        return m ? m[1].toLowerCase() : "";
    }

    return { extract, download };
})();

// ============================================================================
//  Packager — builds metadata.json + zips everything together via JSZip
// ============================================================================

const Packager = (() => {
    function buildArchiveData(parsed, mediaItems) {
        const { tweetResult, tweetLegacy, tweetUser } = parsed;
        const userLegacy = tweetUser.legacy;

        // Long-form note tweets carry the full text and their own entity_set.
        const noteResult = tweetResult.note_tweet?.note_tweet_results?.result;
        const text     = noteResult?.text       ?? tweetLegacy.full_text;
        const entities = noteResult?.entity_set ?? tweetLegacy.entities;

        let quoted_tweet = null;
        if (tweetResult.quoted_status_result?.result) {
            const q = Api.unwrap(tweetResult.quoted_status_result.result);
            const qLegacy = q?.legacy;
            const qUser   = q?.core?.user_results?.result?.legacy;
            if (qLegacy && qUser) {
                quoted_tweet = {
                    tweet_id:    qLegacy.id_str,
                    created_at:  new Date(qLegacy.created_at).toISOString(),
                    screen_name: qUser.screen_name,
                    name:        qUser.name,
                    text:        qLegacy.full_text,
                };
            }
        }

        return {
            tweet_id:           tweetLegacy.id_str,
            url:                `https://${location.hostname}/${userLegacy.screen_name}/status/${tweetLegacy.id_str}`,
            lang:               tweetLegacy.lang,

            created_at:         new Date(tweetLegacy.created_at).toISOString(),
            created_at_raw:     tweetLegacy.created_at,

            text,

            author: {
                user_id:           tweetUser.rest_id,
                screen_name:       userLegacy.screen_name,
                name:              userLegacy.name,
                profile_image_url: userLegacy.profile_image_url_https,
                followers_count:   userLegacy.followers_count,
                following_count:   userLegacy.friends_count,
                verified:          userLegacy.verified,
            },

            stats: {
                retweet_count:  tweetLegacy.retweet_count,
                favorite_count: tweetLegacy.favorite_count,
                reply_count:    tweetLegacy.reply_count,
                quote_count:    tweetLegacy.quote_count,
                bookmark_count: tweetLegacy.bookmark_count,
                view_count:     tweetResult.views?.count ? parseInt(tweetResult.views.count, 10) : null,
            },

            entities: {
                hashtags:      entities?.hashtags      ?? [],
                urls:          entities?.urls          ?? [],
                user_mentions: entities?.user_mentions ?? [],
            },

            // Media descriptors, filenames filled in by `finaliseMetadata`.
            media: mediaItems.map((m, i) => ({
                index:        i + 1,
                type:         m.kind,
                original_url: m.url,
                preview_url:  m.previewUrl,
                width:        m.width,
                height:       m.height,
                duration_ms:  m.durationMs ?? null,
                bitrate:      m.bitrate    ?? null,
            })),

            reply_to:        tweetLegacy.in_reply_to_status_id_str ?? null,
            conversation_id: tweetLegacy.conversation_id_str,
            is_quote:        tweetLegacy.is_quote_status,
            quoted_tweet,

            source:             tweetLegacy.source,
            possibly_sensitive: tweetLegacy.possibly_sensitive ?? false,
        };
    }

    function finaliseMetadata(archiveData, mediaResults) {
        const tweetId = archiveData.tweet_id;
        const meta = { ...archiveData };
        meta.media = meta.media.map((m, i) => {
            const r = mediaResults[i];
            if (r?.failed) {
                return { ...m, filename: null, download_failed: true, download_error: r.error };
            }
            return {
                ...m,
                filename: `${tweetId}_${m.index}.${r.extension}`,
                source_url: r.sourceUrl,
                ...(r.fallbackUsed ? { fallback_size: r.fallbackUsed } : {}),
            };
        });
        meta.archive = {
            archived_at:    new Date().toISOString(),
            script_version: CONFIG.SCRIPT_VERSION,
            source_url:     archiveData.url,
        };
        return meta;
    }

    function buildBaseName(archiveData) {
        const d = new Date(archiveData.created_at);
        const pad = n => String(n).padStart(2, "0");
        const datePart = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
        const timePart = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
        const safeName = sanitizeFilename(archiveData.author.screen_name, { fallback: "unknown" });
        const summary  = summarizeTweetText(archiveData.text, 30);
        const suffix   = summary ? `_${summary}` : "";
        return `${safeName}_${datePart}_${timePart}_${archiveData.tweet_id}${suffix}`;
    }

    async function createZip(metadata, mediaResults, onProgress) {
        if (typeof JSZip !== "function") {
            throw new Error("JSZip not loaded — check the @require directive in the userscript header.");
        }
        const zip = new JSZip();
        addArchiveToZip(zip, metadata, mediaResults);
        log.info("packaging");
        try {
            const blob = await zip.generateAsync(
                { type: "blob" },
                onProgress ? meta => onProgress(meta.percent) : undefined
            );
            log.info("zip built", blob.size, "bytes");
            return blob;
        } catch (err) {
            console.error("[xda] JSZip.generateAsync failed", err);
            throw new Error("Zip packaging failed: " + (err?.message || err));
        }
    }

    function addArchiveToZip(zip, metadata, mediaResults, { groupByUser = false, usedPaths = new Set() } = {}) {
        const parts = [];
        if (groupByUser) {
            const user = sanitizeFilename(metadata.author?.screen_name, { fallback: "unknown" });
            parts.push(`@${user}`);
        }
        parts.push(buildBaseName(metadata));

        let folderPath = parts.join("/");
        if (usedPaths.has(folderPath)) {
            let i = 2;
            while (usedPaths.has(`${folderPath}_${i}`)) i++;
            folderPath = `${folderPath}_${i}`;
        }
        usedPaths.add(folderPath);

        const folder = zip.folder(folderPath);
        folder.file("metadata.json", JSON.stringify(metadata, null, 2));
        mediaResults.forEach((r, i) => {
            if (r?.failed || !r?.blob) return;
            const m = metadata.media[i];
            if (!m?.filename) return;
            folder.file(m.filename, r.blob);
        });
    }

    return { buildArchiveData, finaliseMetadata, buildBaseName, createZip, addArchiveToZip };
})();

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

const Toasts = (() => {
    let container = null;

    function ensureContainer() {
        if (container && document.body.contains(container)) return container;
        container = document.createElement("div");
        container.className = "xda-toasts";
        document.body.append(container);
        return container;
    }

    function create({ initialTitle = "Archiving tweet…" } = {}) {
        const root = document.createElement("div");
        root.className = "xda-toast is-busy";
        root.innerHTML = `
            <div class="xda-toast-head">
                <span class="xda-toast-icon">
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                        <g><path d="${ICON_PATH_SHARE}"></path></g>
                    </svg>
                </span>
                <span class="xda-toast-title"></span>
                <button type="button" class="xda-toast-close" aria-label="Dismiss">×</button>
            </div>
            <div class="xda-toast-msg"></div>
            <div class="xda-toast-bar"><div class="xda-toast-bar-fill"></div></div>
        `.trim();
        ensureContainer().append(root);

        const titleEl = root.querySelector(".xda-toast-title");
        const msgEl   = root.querySelector(".xda-toast-msg");
        const fillEl  = root.querySelector(".xda-toast-bar-fill");
        titleEl.textContent = initialTitle;
        root.querySelector(".xda-toast-close").addEventListener("click", () => root.remove());

        function setProgress(pct) {
            fillEl.style.width = `${Math.max(0, Math.min(100, pct))}%`;
        }
        function clearStatusClass() {
            root.classList.remove("is-busy", "is-done", "is-error");
        }
        let dismissTimer = 0;
        function scheduleDismiss(ms) {
            clearTimeout(dismissTimer);
            dismissTimer = setTimeout(() => root.remove(), ms);
        }

        return {
            setTitle(text) { titleEl.textContent = text; },
            update({ phase, current, total, progress }) {
                clearStatusClass();
                root.classList.add("is-busy");
                if (phase === "fetching") {
                    msgEl.textContent = "Fetching tweet…";
                    setProgress(progress?.total ? (progress.loaded / progress.total) * 100 : 5);
                } else if (phase === "downloading") {
                    if (total) {
                        msgEl.textContent = `Downloading media ${current ?? 0}/${total}`;
                        const itemPct = progress?.total ? progress.loaded / progress.total : 0;
                        setProgress(((current ?? 0) + itemPct) / total * 100);
                    } else {
                        msgEl.textContent = "Downloading…";
                    }
                } else if (phase === "packaging") {
                    const pct = progress?.total ? (progress.loaded / progress.total) * 100 : 0;
                    msgEl.textContent = pct
                        ? `Packaging zip… ${pct.toFixed(0)}%`
                        : "Packaging zip…";
                    setProgress(pct || 5);
                }
            },
            done(message) {
                clearStatusClass();
                root.classList.add("is-done");
                msgEl.textContent = message;
                setProgress(100);
                scheduleDismiss(6000);
            },
            error(message) {
                clearStatusClass();
                root.classList.add("is-error");
                msgEl.textContent = message;
                setProgress(0);
                scheduleDismiss(15000);
            },
        };
    }

    return { create };
})();

// ============================================================================
//  Tweet text summary — used in the archive filename
// ============================================================================

function summarizeTweetText(text, maxChars = 30) {
    if (!text) return "";
    const cleaned = text
        .replace(/https?:\/\/\S+/g, "")
        .replace(/[\r\n\t]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!cleaned) return "";
    const truncated = [...cleaned].slice(0, maxChars).join("").trim();
    return sanitizeFilename(truncated, { maxLen: maxChars, fallback: "" });
}

function describeArchive(archiveData) {
    return `@${archiveData.author.screen_name} · ${summarizeTweetText(archiveData.text, 40) || "(media)"}`;
}

// ============================================================================
//  Queue — collect tweet ids, download serially, then package by user
// ============================================================================

const QueueUI = (() => {
    let panel = null;
    let titleEl = null;
    let summaryEl = null;
    let progressFillEl = null;
    let progressTextEl = null;
    let listEl = null;
    let actionsEl = null;
    let messageEl = null;
    let messageTimer = 0;

    function ensurePanel() {
        if (panel && document.body.contains(panel)) return panel;
        panel = document.createElement("div");
        panel.className = "xda-queue";
        panel.innerHTML = `
            <div class="xda-queue-head">
                <div>
                    <div class="xda-queue-title"></div>
                    <div class="xda-queue-summary"></div>
                </div>
            </div>
            <div class="xda-queue-progress">
                <div class="xda-queue-progress-fill"></div>
                <span class="xda-queue-progress-text">0%</span>
            </div>
            <div class="xda-queue-list"></div>
            <div class="xda-queue-actions"></div>
            <div class="xda-queue-message"></div>
        `.trim();
        document.body.append(panel);

        titleEl = panel.querySelector(".xda-queue-title");
        summaryEl = panel.querySelector(".xda-queue-summary");
        progressFillEl = panel.querySelector(".xda-queue-progress-fill");
        progressTextEl = panel.querySelector(".xda-queue-progress-text");
        listEl = panel.querySelector(".xda-queue-list");
        actionsEl = panel.querySelector(".xda-queue-actions");
        messageEl = panel.querySelector(".xda-queue-message");
        update();
        return panel;
    }

    function makeButton(label, onClick, extraClass = "") {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `xda-queue-action ${extraClass}`.trim();
        btn.textContent = label;
        btn.addEventListener("click", onClick);
        return btn;
    }

    function statusText(status) {
        return ({
            pending: "Pending",
            downloading: "Downloading",
            done: "Done",
            failed: "Failed",
        })[status] || status;
    }

    function update() {
        ensurePanel();
        const queue = DownloadQueue.getQueue();
        const running = DownloadQueue.isRunning();
        const done = queue.filter(i => i.status === "done").length;
        const failed = queue.filter(i => i.status === "failed").length;
        const finished = done + failed;
        const total = queue.length;
        const pending = queue.filter(i => i.status === "pending").length;
        const current = queue.find(i => i.status === "downloading");
        const pct = total ? Math.floor((finished / total) * 100) : 0;

        panel.classList.toggle("is-visible", running || total > 0);
        titleEl.textContent = running ? `Serial download ${finished}/${total}` : `Tweet queue ${pending}`;
        summaryEl.textContent = current
            ? current.label || `Tweet ${current.tweetId}`
            : total
                ? "Ready to download"
                : "Click tweet archive buttons to add them";
        progressFillEl.style.width = `${pct}%`;
        progressTextEl.textContent = `${pct}%`;

        listEl.innerHTML = "";
        queue.forEach((item, index) => {
            const row = document.createElement("div");
            row.className = `xda-queue-row is-${item.status}`;
            const label = document.createElement("span");
            label.className = "xda-queue-row-label";
            label.textContent = item.label || `Tweet ${item.tweetId}`;
            const state = document.createElement("span");
            state.className = "xda-queue-row-state";
            state.textContent = statusText(item.status);
            row.append(label, state);
            if (!running && item.status === "pending") {
                const remove = document.createElement("button");
                remove.type = "button";
                remove.className = "xda-queue-remove";
                remove.textContent = "×";
                remove.title = "Remove";
                remove.addEventListener("click", () => DownloadQueue.removeAt(index));
                row.append(remove);
            }
            listEl.append(row);
        });

        actionsEl.innerHTML = "";
        if (running) {
            actionsEl.append(makeButton(DownloadQueue.isPaused() ? "Resume" : "Pause", () => {
                if (DownloadQueue.isPaused()) DownloadQueue.resume();
                else DownloadQueue.pause();
            }));
            actionsEl.append(makeButton("Cancel", () => DownloadQueue.cancel()));
        } else {
            if (pending > 0) actionsEl.append(makeButton(`Start ${pending}`, () => DownloadQueue.startManual(), "is-primary"));
            if (total > 0) actionsEl.append(makeButton("Clear", () => DownloadQueue.clear()));
        }
    }

    function showMessage(message) {
        ensurePanel();
        messageEl.textContent = message;
        clearTimeout(messageTimer);
        messageTimer = setTimeout(() => { if (messageEl) messageEl.textContent = ""; }, 3500);
    }

    function showPackaging(percent = 0) {
        ensurePanel();
        titleEl.textContent = "Packaging";
        summaryEl.textContent = "Building user folders in ZIP";
        progressFillEl.style.width = `${Math.floor(percent)}%`;
        progressTextEl.textContent = `${Math.floor(percent)}%`;
    }

    function showComplete({ succeeded, failed, zipBlob, zipName }) {
        ensurePanel();
        titleEl.textContent = "Download complete";
        summaryEl.textContent = `${succeeded} saved, ${failed} failed`;
        progressFillEl.style.width = "100%";
        progressTextEl.textContent = "100%";
        actionsEl.innerHTML = "";
        if (zipBlob) actionsEl.append(makeButton("Save ZIP again", () => downloadBlob(zipBlob, zipName), "is-primary"));
        actionsEl.append(makeButton("Clear", () => DownloadQueue.clear()));
    }

    return { ensurePanel, update, showMessage, showPackaging, showComplete };
})();

const DownloadQueue = (() => {
    const queue = [];
    let running = false;
    let paused = false;
    let cancelled = false;
    let currentIndex = 0;
    let lastZipBlob = null;
    let lastZipName = "";

    function enqueue(tweetId, button = null) {
        if (!tweetId) return false;
        if (!running && queue.length && queue.every(i => i.status === "done" || i.status === "failed")) {
            queue.length = 0;
            currentIndex = 0;
            lastZipBlob = null;
            lastZipName = "";
        }
        const existing = queue.find(i => i.tweetId === tweetId);
        if (existing) {
            QueueUI.showMessage("Already queued");
            if (button) button.setState(existing.status === "done" ? "done" : "queued");
            return false;
        }
        queue.push({
            tweetId,
            button,
            status: "pending",
            label: `Tweet ${tweetId}`,
            result: null,
            error: "",
        });
        if (button) button.setState("queued");
        QueueUI.update();
        return true;
    }

    function startManual() {
        if (running) return;
        if (!queue.some(i => i.status === "pending")) {
            QueueUI.showMessage("Queue is empty");
            return;
        }
        start();
    }

    function removeAt(index) {
        if (running || index < 0 || index >= queue.length) return;
        const [item] = queue.splice(index, 1);
        if (item?.button) item.button.setState(History.has(item.tweetId) ? "archived" : "idle");
        QueueUI.update();
    }

    function clear() {
        if (running) return;
        for (const item of queue) {
            if (item.button) item.button.setState(History.has(item.tweetId) ? "archived" : "idle");
        }
        queue.length = 0;
        currentIndex = 0;
        lastZipBlob = null;
        lastZipName = "";
        QueueUI.update();
    }

    async function start() {
        running = true;
        paused = false;
        cancelled = false;
        QueueUI.update();

        while (currentIndex < queue.length) {
            while (paused && !cancelled) await sleep(200);
            if (cancelled) break;

            const item = queue[currentIndex];
            if (item.status !== "pending") {
                currentIndex++;
                continue;
            }

            item.status = "downloading";
            if (item.button) item.button.setState("busy");
            QueueUI.update();

            try {
                const result = await collectTweetArchive(item.tweetId, {
                    onArchiveData: archiveData => {
                        item.label = describeArchive(archiveData);
                        QueueUI.update();
                    },
                    onProgress: () => QueueUI.update(),
                });
                item.result = result;
                item.status = "done";
                History.add(item.tweetId);
                if (item.button) item.button.setState("done", { message: "Queued item saved" });
            } catch (err) {
                item.error = err?.message || String(err);
                item.status = "failed";
                if (item.button) item.button.setState("error", { message: item.error });
                QueueUI.showMessage(`Failed: ${item.error}`);
            }

            currentIndex++;
            QueueUI.update();
            if (currentIndex < queue.length) await sleep(CONFIG.QUEUE_DELAY_MS);
        }

        running = false;
        paused = false;

        if (cancelled) {
            QueueUI.showMessage("Download cancelled");
            QueueUI.update();
            return;
        }

        await finalize();
    }

    async function finalize() {
        const completed = queue.filter(i => i.status === "done" && i.result);
        const failed = queue.filter(i => i.status === "failed").length;
        if (!completed.length) {
            QueueUI.showComplete({ succeeded: 0, failed, zipBlob: null, zipName: "" });
            return;
        }

        if (typeof JSZip !== "function") {
            throw new Error("JSZip not loaded — check the @require directive in the userscript header.");
        }
        const zip = new JSZip();
        const usedPaths = new Set();
        for (const item of completed) {
            Packager.addArchiveToZip(zip, item.result.finalMeta, item.result.mediaResults, {
                groupByUser: true,
                usedPaths,
            });
        }

        QueueUI.showPackaging(0);
        lastZipBlob = await zip.generateAsync({ type: "blob" }, meta => QueueUI.showPackaging(meta.percent));
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        lastZipName = `x_archive_${stamp}.zip`;
        downloadBlob(lastZipBlob, lastZipName);
        QueueUI.showComplete({
            succeeded: completed.length,
            failed,
            zipBlob: lastZipBlob,
            zipName: lastZipName,
        });
    }

    return {
        enqueue,
        startManual,
        removeAt,
        clear,
        pause() { paused = true; QueueUI.update(); },
        resume() { paused = false; QueueUI.update(); },
        cancel() { cancelled = true; paused = false; },
        isRunning: () => running,
        isPaused: () => paused,
        getQueue: () => queue,
    };
})();

// ============================================================================
//  Button — a tiny state-machine UI element
// ============================================================================

const ICON_PATH_SHARE =
    "M12 2.59l5.7 5.7-1.41 1.42L13 6.41V16h-2V6.41l-3.3 3.3-1.41-1.42L12 2.59z" +
    "M21 15l-.02 3.51c0 1.38-1.12 2.49-2.5 2.49H5.5C4.11 21 3 19.88 3 18.5V15h2v3.5" +
    "c0 .28.22.5.5.5h12.98c.28 0 .5-.22.5-.5L19 15h2z";
// Filled circle exclamation — error state only.
const ICON_PATH_ERROR =
    "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2z" +
    "m-1 15h2v-2h-2v2zm0-4h2V7h-2v6z";

class Button {
    constructor(tweetId) {
        this.tweetId = tweetId;
        this.state = "idle";
        this.element = this._build();
        if (History.has(tweetId)) this.setState("archived");
    }

    _build() {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "xda-btn";
        btn.setAttribute("aria-label", "Archive this tweet");
        // SVG built via DOM (avoids the SVG-namespace `innerHTML` quirk on
        // older Safari) but the path string is the verbatim share icon.
        const SVG_NS = "http://www.w3.org/2000/svg";
        const svg = document.createElementNS(SVG_NS, "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("aria-hidden", "true");
        svg.classList.add("xda-svg");
        const g = document.createElementNS(SVG_NS, "g");
        const path = document.createElementNS(SVG_NS, "path");
        path.setAttribute("d", ICON_PATH_SHARE);
        g.append(path);
        svg.append(g);
        btn.append(svg);
        btn.addEventListener("click", e => this._onClick(e));
        return btn;
    }

    async _onClick(event) {
        event.preventDefault();
        event.stopPropagation();
        if (this.state === "busy") return;
        DownloadQueue.enqueue(this.tweetId, this);
    }

    /**
     * Per-archive *progress* and verbose status text live in a corner Toast,
     * so the button itself stays minimal — colour + icon swap only.
     *
     * @param {"idle"|"archived"|"queued"|"busy"|"done"|"error"} state
     * @param {{ message?: string }} [info]
     */
    setState(state, info = {}) {
        this.state = state;
        const btn  = this.element;
        const path = btn.querySelector(".xda-svg path");

        btn.classList.remove("is-idle", "is-archived", "is-queued", "is-busy", "is-done", "is-error");
        btn.classList.add(`is-${state}`);

        if (state === "error") {
            if (path) path.setAttribute("d", ICON_PATH_ERROR);
            btn.title = "Archive failed: " + (info.message || "unknown error");
        } else {
            if (path) path.setAttribute("d", ICON_PATH_SHARE);
            btn.title = ({
                idle:     "Archive this tweet",
                archived: "Already archived — click to re-archive",
                queued:   "Queued for serial download",
                busy:     "Archiving… (see progress bottom-right)",
                done:     info.message || "Archived",
            })[state] || "";
        }
    }
}

// ============================================================================
//  archiveTweet — the orchestrator
// ============================================================================

async function collectTweetArchive(tweetId, hooks = {}) {
    if (!tweetId) throw new Error("Missing tweet id.");

    hooks.onProgress?.({ phase: "fetching" });
    const json   = await Api.fetchTweet(tweetId);
    const parsed = Api.parseRoot(json);
    const mediaItems  = Media.extract(parsed);
    const archiveData = Packager.buildArchiveData(parsed, mediaItems);
    hooks.onArchiveData?.(archiveData, mediaItems);
    log.info("fetched", tweetId, "·", mediaItems.length, "media items");

    const total = mediaItems.length;
    const mediaResults = [];
    for (let i = 0; i < total; i++) {
        hooks.onProgress?.({ phase: "downloading", current: i, total });
        try {
            const result = await Media.download(mediaItems[i], p =>
                hooks.onProgress?.({ phase: "downloading", current: i, total, progress: p })
            );
            mediaResults.push({ ...result, failed: false });
            log.info(`media ${i + 1}/${total} done · ${result.blob.size} bytes`);
        } catch (err) {
            log.warn(`media ${i + 1}/${total} failed`, err);
            mediaResults.push({ failed: true, error: err.message, extension: "bin" });
        }
        hooks.onProgress?.({ phase: "downloading", current: i + 1, total });
    }

    const finalMeta = Packager.finaliseMetadata(archiveData, mediaResults);
    return { archiveData, finalMeta, mediaResults, total };
}

async function archiveTweet(tweetId, button) {
    if (!tweetId) throw new Error("Missing tweet id.");

    const toast = Toasts.create({ initialTitle: `Tweet ${tweetId}` });
    log.info("archive start", tweetId);

    try {
        button.setState("busy");
        const { archiveData, finalMeta, mediaResults, total } = await collectTweetArchive(tweetId, {
            onArchiveData: data => toast.setTitle(describeArchive(data)),
            onProgress: info => toast.update(info),
        });

        toast.update({ phase: "packaging" });
        const zipBlob   = await Packager.createZip(finalMeta, mediaResults,
            pct => toast.update({ phase: "packaging", progress: { loaded: pct, total: 100 } })
        );

        const filename = Packager.buildBaseName(archiveData) + ".zip";
        downloadBlob(zipBlob, filename);
        History.add(tweetId);
        log.info("archive done", filename);

        const failedCount = mediaResults.filter(r => r.failed).length;
        const doneMsg = failedCount
            ? `Saved ${total - failedCount}/${total} media · ${filename}`
            : `Saved · ${filename}`;
        button.setState("done", { message: doneMsg });
        toast.done(doneMsg);
    } catch (err) {
        toast.error(err?.message || String(err));
        throw err;
    }
}

// ============================================================================
//  Injector — overlay one Button below each tweet's avatar
// ============================================================================

const Injector = {
    AVATAR_SELECTORS: [
        '[data-post-avatar="true"]',
        '[data-testid="Tweet-User-Avatar"]',
    ],
    TIME_LINK_SELECTORS: [
        'a[id$="-time"]',
        'time',
    ],

    scan() {
        const articles = document.querySelectorAll("article");
        for (const article of articles) {
            if (article.parentElement?.closest("article")) continue;
            const tweetId = Injector._tweetIdOf(article);
            if (!tweetId) continue;

            const attachedId = article.getAttribute("data-xda-attached");
            const existing = article.querySelector(":scope > ." + CONFIG.BUTTON_CLASS);
            if (existing && attachedId === tweetId) continue;
            existing?.remove();
            article.setAttribute("data-xda-attached", tweetId);

            if (getComputedStyle(article).position === "static") {
                article.style.position = "relative";
            }
            try {
                const btn = new Button(tweetId);
                article.append(btn.element);
                Injector._positionBelowAvatar(btn.element, article);
            } catch (err) {
                log.warn("button build failed", err);
            }
        }
    },

    _positionBelowAvatar(btnEl, article) {
        const avatar = Injector._avatarOf(article);
        if (avatar && avatar.offsetWidth > 0) {
            const articleRect = article.getBoundingClientRect();
            const avatarRect  = avatar.getBoundingClientRect();
            const buttonW     = 28;
            const left = avatarRect.left   - articleRect.left + (avatarRect.width  - buttonW) / 2;
            const top  = avatarRect.bottom - articleRect.top + 12;
            btnEl.style.left = `${Math.max(0, left)}px`;
            btnEl.style.top  = `${top}px`;
        } else {
            btnEl.style.left = "6px";
            btnEl.style.top  = "52px";
        }
    },

    _avatarOf(article) {
        for (const selector of Injector.AVATAR_SELECTORS) {
            const el = article.querySelector(selector);
            if (el) return el;
        }
        return null;
    },

    _tweetIdOf(article) {
        const candidates = [];
        for (const selector of Injector.TIME_LINK_SELECTORS) {
            const el = article.querySelector(selector);
            if (!el) continue;
            candidates.push(el.closest('a[href*="/status/"]') ?? el.querySelector?.('a[href*="/status/"]'));
        }
        candidates.push(...article.querySelectorAll('a[href*="/status/"]'));
        for (const link of candidates) {
            const href = link?.getAttribute?.("href");
            const m = href?.match(/^\/([^/]+)\/status\/(\d+)\/?(?:\?.*)?$/);
            if (m) return m[2];
        }
        return null;
    },
};

// ============================================================================
//  Settings UI
// ============================================================================

function showSettings() {
    document.querySelector(".xda-modal")?.remove();
    const s = Settings.all();
    const historyCount = (Storage.get(LS_KEYS.history, []) || []).length;
    const wrap = document.createElement("div");
    wrap.className = "xda-modal";
    wrap.innerHTML = `
        <div class="xda-modal-box">
            <h3>X Download Archive</h3>
            <p>v${CONFIG.SCRIPT_VERSION}</p>
            <label>
                <input type="checkbox" name="firefoxFix" ${s.firefoxFix ? "checked" : ""}>
                Firefox Strict Tracking Protection fix
            </label>
            <p class="xda-modal-hint">
                Click an archive button on any tweet to download a zip with
                <code>metadata.json</code> + the original media.
            </p>
            <p class="xda-modal-hint">
                Reload the page after changing settings.
            </p>
            <p class="xda-modal-hint">
                History entries: ${historyCount}.
            </p>
            <div class="xda-modal-actions">
                <button data-act="reload">Reload page</button>
                <button data-act="close">Close</button>
            </div>
        </div>
    `;
    document.body.append(wrap);

    wrap.querySelectorAll('input[type="checkbox"]').forEach(cb => {
        cb.addEventListener("change", () => Settings.update({ [cb.name]: cb.checked }));
    });
    wrap.querySelector('[data-act="reload"]').addEventListener("click", () => location.reload());
    wrap.querySelector('[data-act="close"]').addEventListener("click", () => wrap.remove());
    wrap.addEventListener("click", e => { if (e.target === wrap) wrap.remove(); });
}

// ============================================================================
//  CSS
// ============================================================================

const STYLES = `
/* ── Hover-reveal overlay button ─────────────────────────────────────────
 * don't hard-code top/left here so the rule stays valid
 * even when X changes article padding / avatar size.
 */
.${CONFIG.BUTTON_CLASS} {
    position: absolute;
    z-index: 10;
    width: 28px;
    height: 28px;
    padding: 5px;
    border: 0;
    border-radius: 50%;
    background: rgba(15, 20, 25, 0.78);
    color: rgb(239, 243, 244);
    cursor: pointer;
    opacity: 0;
    transition: opacity 0.15s ease, background 0.15s ease, transform 0.1s ease;
    box-sizing: border-box;
    line-height: 0;
}
article:hover > .${CONFIG.BUTTON_CLASS},
.${CONFIG.BUTTON_CLASS}:focus,
.${CONFIG.BUTTON_CLASS}.is-queued,
.${CONFIG.BUTTON_CLASS}.is-busy,
.${CONFIG.BUTTON_CLASS}.is-done,
.${CONFIG.BUTTON_CLASS}.is-error {
    opacity: 1;
}
.${CONFIG.BUTTON_CLASS}:hover                  { transform: scale(1.06); background: rgba(29, 155, 240, 0.95); }
.${CONFIG.BUTTON_CLASS}.is-archived            { background: rgba(29, 155, 240, 0.92); }
.${CONFIG.BUTTON_CLASS}.is-archived:hover      { background: rgba(29, 155, 240, 0.95); }
.${CONFIG.BUTTON_CLASS}.is-busy                { background: rgba(255, 152,   0, 0.95); }
.${CONFIG.BUTTON_CLASS}.is-done                { background: rgba(  0, 186, 124, 0.95); }
.${CONFIG.BUTTON_CLASS}.is-error               { background: rgba(244,  33,  46, 0.95); }

/* Verbatim share-button path, rotated 180° → arrow points down for "save". */
.${CONFIG.BUTTON_CLASS} .xda-svg {
    width: 100%;
    height: 100%;
    fill: currentColor;
    transform: rotate(180deg);
    display: block;
}

/* ── Bottom-right toast ─────────────────────────────────────────────── */
.xda-toasts {
    position: fixed;
    right: 20px;
    bottom: 20px;
    z-index: 9999;
    display: flex;
    flex-direction: column-reverse;
    gap: 8px;
    pointer-events: none;
    color-scheme: light dark;
    max-width: min(360px, calc(100vw - 40px));
}
.xda-toast {
    pointer-events: auto;
    background: rgba(21, 32, 43, 0.95);
    color: #fff;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 10px;
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
    padding: 10px 12px;
    font: 13px/1.4 system-ui, -apple-system, sans-serif;
    overflow: hidden;
    animation: xda-toast-in 0.18s ease-out;
}
@keyframes xda-toast-in {
    from { opacity: 0; transform: translateY(10px); }
    to   { opacity: 1; transform: translateY(0);    }
}
.xda-toast-head {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 600;
    margin-bottom: 4px;
}
.xda-toast-icon {
    display: inline-flex;
    width: 18px;
    height: 18px;
    color: rgb(120, 175, 240);
    flex-shrink: 0;
}
.xda-toast-icon svg {
    width: 100%;
    height: 100%;
    fill: currentColor;
    transform: rotate(180deg);
}
.xda-toast-title {
    flex: 1 1 auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.xda-toast-close {
    background: transparent;
    border: 0;
    color: rgba(255, 255, 255, 0.6);
    font: 16px/1 sans-serif;
    cursor: pointer;
    padding: 0 4px;
    flex-shrink: 0;
}
.xda-toast-close:hover { color: #fff; }
.xda-toast-msg {
    color: rgba(255, 255, 255, 0.78);
    margin-bottom: 6px;
    word-break: break-word;
}
.xda-toast-bar {
    height: 3px;
    background: rgba(255, 255, 255, 0.12);
    border-radius: 2px;
    overflow: hidden;
}
.xda-toast-bar-fill {
    height: 100%;
    width: 0;
    background: rgb( 29, 155, 240);
    transition: width 0.15s linear;
}
.xda-toast.is-done    .xda-toast-bar-fill { background: rgb(  0, 186, 124); }
.xda-toast.is-done    .xda-toast-icon     { color: rgb(  0, 186, 124); }
.xda-toast.is-error   .xda-toast-bar-fill { background: rgb(244,  33,  46); }
.xda-toast.is-error   .xda-toast-icon     { color: rgb(244,  33,  46); }

/* ── Queue panel ─────────────────────────────────────────────────────── */
.xda-queue {
    position: fixed;
    left: 20px;
    bottom: 20px;
    z-index: 9998;
    width: min(340px, calc(100vw - 40px));
    box-sizing: border-box;
    background: rgba(21, 32, 43, 0.95);
    color: #fff;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 10px;
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
    padding: 10px 12px;
    font: 13px/1.35 system-ui, -apple-system, sans-serif;
    color-scheme: light dark;
    display: none;
}
.xda-queue.is-visible {
    display: block;
}
.xda-queue-title {
    font-weight: 700;
}
.xda-queue-summary {
    margin-top: 2px;
    color: rgba(255, 255, 255, 0.72);
    font-size: 12px;
}
.xda-queue-progress {
    position: relative;
    height: 14px;
    margin: 9px 0 8px;
    border-radius: 999px;
    overflow: hidden;
    background: rgba(255, 255, 255, 0.14);
}
.xda-queue-progress-fill {
    height: 100%;
    width: 0;
    background: rgb(29, 155, 240);
    transition: width 0.18s linear;
}
.xda-queue-progress-text {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 11px;
    font-weight: 650;
}
.xda-queue-list {
    max-height: 168px;
    overflow-y: auto;
    border-top: 1px solid rgba(255, 255, 255, 0.12);
    border-bottom: 1px solid rgba(255, 255, 255, 0.12);
}
.xda-queue-list:empty {
    display: none;
}
.xda-queue-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 28px;
    padding: 3px 0;
}
.xda-queue-row-label {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.xda-queue-row-state {
    flex: 0 0 auto;
    color: rgba(255, 255, 255, 0.58);
    font-size: 11px;
}
.xda-queue-row.is-downloading .xda-queue-row-label { color: rgb(255, 204, 102); }
.xda-queue-row.is-done        .xda-queue-row-label { color: rgb(  0, 186, 124); }
.xda-queue-row.is-failed      .xda-queue-row-label { color: rgb(244,  33,  46); }
.xda-queue-remove,
.xda-queue-action {
    border: 1px solid rgba(255, 255, 255, 0.22);
    background: rgba(255, 255, 255, 0.09);
    color: #fff;
    cursor: pointer;
    font: inherit;
}
.xda-queue-remove {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    line-height: 18px;
}
.xda-queue-actions {
    display: flex;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 8px;
}
.xda-queue-action {
    border-radius: 6px;
    padding: 5px 10px;
}
.xda-queue-action:hover,
.xda-queue-remove:hover {
    background: rgba(255, 255, 255, 0.16);
}
.xda-queue-action.is-primary {
    background: rgb(29, 155, 240);
    border-color: rgb(29, 155, 240);
}
.xda-queue-message {
    min-height: 16px;
    margin-top: 6px;
    color: rgb(255, 204, 102);
    font-size: 12px;
}

.xda-modal {
    position: fixed; inset: 0;
    background: rgba(0, 0, 0, 0.4);
    display: flex; align-items: center; justify-content: center;
    z-index: 99999;
    color-scheme: light;
}
.xda-modal-box {
    background: #fff;
    color: #111;
    min-width: 320px;
    max-width: 480px;
    padding: 16px 20px;
    border-radius: 8px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
    font-family: system-ui, sans-serif;
}
.xda-modal-box h3 { margin: 0 0 4px; }
.xda-modal-box p  { margin: 4px 0; font-size: 13px; color: #444; }
.xda-modal-box label { display: block; margin: 8px 0; font-size: 14px; }
.xda-modal-hint code {
    background: #f1f1f1; padding: 0 4px; border-radius: 3px; font-size: 12px;
}
.xda-modal-actions {
    display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px;
}
.xda-modal-actions button {
    padding: 6px 12px;
    border: 1px solid #999;
    border-radius: 4px;
    background: #fafafa;
    cursor: pointer;
    font: inherit;
}
.xda-modal-actions button:hover  { background: #eee; }
.xda-modal-actions button:active { background: #ddd; }
`;

// ============================================================================
//  Bootstrap
// ============================================================================

(function bootstrap() {
    document.head.append(
        Object.assign(document.createElement("style"), { textContent: STYLES })
    );

    // Expose a console hook regardless of grant level — useful for power users
    // who want to inspect / reset history or trigger settings from DevTools.
    try {
        window.__xda = Object.freeze({
            version: CONFIG.SCRIPT_VERSION,
            showSettings,
            settings: Settings,
            history:  History,
            api:      Api,
            queue:    DownloadQueue,
            showQueue: QueueUI.ensurePanel,
        });
    } catch {}

    if (typeof GM === "object" && typeof GM?.registerMenuCommand === "function") {
        GM.registerMenuCommand("X Download Archive — settings", showSettings);
    }

    const safeScan = () => {
        try { Injector.scan(); }
        catch (err) { log.error("Injector.scan", err); }
    };
    const throttledScan = throttle(safeScan, CONFIG.SCAN_THROTTLE_MS);

    new MutationObserver(throttledScan).observe(document.body, {
        subtree: true,
        childList: true,
    });
    safeScan();
    QueueUI.ensurePanel();

    log.info("X Download Archive ready", { version: CONFIG.SCRIPT_VERSION, site: SITE_NAME });
})();
