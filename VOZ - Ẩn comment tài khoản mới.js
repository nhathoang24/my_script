// ==UserScript==
// @name         VOZ - Ẩn comment & thread tài khoản mới
// @namespace    http://tampermonkey.net/
// @version      5.0
// @description  Ẩn comment, quote và thread của tài khoản mới tạo, có nút Show để xem lại
// @match        https://voz.vn/t/*
// @match        https://voz.vn/f/*
// @match        https://voz.vn/whats-new/*
// @match        https://voz.vn/
// @icon         https://voz.vn/styles/next/xenforo/voz-logo-192.png?v=1
// @grant        GM_getValue
// @grant        GM_setValue
// ==/UserScript==
(function () {
    'use strict';

    // ───────────────────────── CẤU HÌNH ─────────────────────────
    const AGE_DAYS = 14;                 // tài khoản dưới số ngày này bị coi là "mới" (30 = 1 tháng)
    const HIDE_THREAD_COMPLETELY = false; // true = ẩn hẳn thread ở danh sách, không có nút Show
    const MAX_CONCURRENT = 5;            // số request profile chạy song song
    const CACHE_KEY = 'voz_joined_cache_v1'; // cache lâu dài ngày tham gia của user
    // ────────────────────────────────────────────────────────────

    const DAY_MS = 24 * 60 * 60 * 1000;
    const AGE_THRESHOLD_MS = AGE_DAYS * DAY_MS;

    let activeRequests = 0;
    const queue = [];
    const sessionCache = {}; // userId -> 'pending' | { joinedTs }

    // Cache lâu dài: chỉ lưu joinedTs (ngày tham gia không bao giờ đổi)
    let persistent = {};
    try { persistent = JSON.parse(GM_getValue(CACHE_KEY, '{}')) || {}; } catch (e) { persistent = {}; }
    let saveTimer = null;
    function savePersistent() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            try { GM_setValue(CACHE_KEY, JSON.stringify(persistent)); } catch (e) { /* ignore */ }
        }, 500);
    }

    // ───────────────────────── TIỆN ÍCH ─────────────────────────
    function normalizeUsername(username) {
        return (username || '').trim().replace(/^@+/, '');
    }

    function getDaysJoined(joinedTs) {
        if (!joinedTs || isNaN(joinedTs)) return null;
        const days = Math.floor((Date.now() - joinedTs * 1000) / DAY_MS);
        return days >= 0 ? days : null;
    }

    function getDaysLabel(joinedTs) {
        const days = getDaysJoined(joinedTs);
        return days === null ? '?' : days === 0 ? 'Hôm nay' : `${days} ngày`;
    }

    function isNewAccount(joinedTs) {
        return !!joinedTs && (Date.now() - joinedTs * 1000) < AGE_THRESHOLD_MS;
    }

    function getAuthorInfo(messageEl) {
        if (!messageEl) return null;
        const nameLink = messageEl.querySelector('.message-user .message-userDetails a.username[data-user-id]');
        const fallbackLink = messageEl.querySelector('.message-user [data-user-id]');
        const authorEl = nameLink || fallbackLink;
        if (!authorEl) return null;

        const userId = authorEl.dataset.userId;
        const username = normalizeUsername(authorEl.getAttribute('data-username'))
                      || normalizeUsername(authorEl.querySelector('[itemprop="name"]')?.textContent)
                      || normalizeUsername(authorEl.textContent);
        if (!userId || !username) return null;
        return { userId, username };
    }

    // Tác giả của thread trong danh sách (không phải người trả lời cuối)
    function getThreadAuthor(itemEl) {
        const linkEl = itemEl.querySelector('.structItem-cell--main a.username[data-user-id]');
        const iconEl = itemEl.querySelector('.structItem-cell--icon [data-user-id]');
        const el = linkEl || iconEl;
        if (!el) return null;

        const userId = el.dataset.userId;
        const username = normalizeUsername(el.getAttribute('data-username'))
                      || normalizeUsername(itemEl.dataset.author)
                      || (linkEl ? normalizeUsername(linkEl.textContent) : '');
        if (!userId || !username) return null;
        return { userId, username };
    }

    function getUsernameFromMessage(messageEl, userId) {
        const authorEl = messageEl.querySelector(`.message-user .message-userDetails a.username[data-user-id="${userId}"]`)
                      || messageEl.querySelector(`.message-user [data-user-id="${userId}"]`);
        return normalizeUsername(authorEl?.getAttribute('data-username'))
            || normalizeUsername(authorEl?.querySelector('[itemprop="name"]')?.textContent)
            || normalizeUsername(authorEl?.textContent)
            || `#${userId}`;
    }

    function getQuoteMemberId(quoteEl) {
        const m = (quoteEl.getAttribute('data-attributes') || '').match(/member:\s*(\d+)/);
        return m ? m[1] : null;
    }

    const ICON_SVG = (size) => `
        <svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="#c8a876" stroke-width="2.5"
             stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;opacity:0.8">
            <circle cx="12" cy="12" r="10"/>
            <line x1="12" y1="8" x2="12" y2="12"/>
            <line x1="12" y1="16" x2="12.01" y2="16"/>
        </svg>`;

    // Tạo thanh thông báo dùng chung cho post / thread / quote
    function buildBar({ className, label, username, joinedTs, iconSize }) {
        const bar = document.createElement('div');
        bar.className = className;
        bar.innerHTML = `
            ${ICON_SVG(iconSize)}
            <span class="voz-label"></span>
            <span class="voz-dot">·</span>
            <span class="voz-username"></span>
            <span class="voz-dot">·</span>
            <span class="voz-days"></span>
            <button class="voz-show-btn" type="button">👁 Show</button>
        `;
        bar.querySelector('.voz-label').textContent = label;
        bar.querySelector('.voz-username').textContent = username;
        bar.querySelector('.voz-days').textContent = `🕐 ${getDaysLabel(joinedTs)}`;
        return bar;
    }

    // ───────────────────────── CSS ─────────────────────────
    function injectStyle() {
        if (document.querySelector('#voz-filter-style')) return;
        const style = document.createElement('style');
        style.id = 'voz-filter-style';
        style.textContent = `
            .voz-notice-bar {
                display: flex;
                align-items: center;
                gap: 6px;
                padding: 6px 12px;
                font-size: 12px;
                font-family: system-ui, sans-serif;
                color: #7a6a50;
                background: #f5f0e8;
                border-left: 3px solid #c8a876;
                border-bottom: 1px solid #e0d5c0;
                box-sizing: border-box;
            }
            .structItem--thread > .voz-notice-bar { width: 100%; }
            .voz-notice-bar .voz-label { color: #9a8060; font-size: 11.5px; }
            .voz-notice-bar .voz-username { color: #7a6040; font-weight: 600; font-size: 11.5px; }
            .voz-notice-bar .voz-days {
                color: #b07840;
                font-size: 11px;
                font-weight: 500;
                background: #ecdfc8;
                padding: 1px 6px;
                border-radius: 3px;
                white-space: nowrap;
            }
            .voz-dot { color: #c0aa88; font-size: 10px; }
            .voz-show-btn {
                margin-left: 4px;
                padding: 2px 10px;
                background: #fff;
                color: #4a7abf;
                border: 1px solid #aac0e0;
                border-radius: 4px;
                cursor: pointer;
                font-size: 11px;
                font-family: system-ui, sans-serif;
                font-weight: 500;
                letter-spacing: 0.02em;
                transition: all 0.15s;
                line-height: 1.8;
                white-space: nowrap;
                box-shadow: 0 1px 2px rgba(0,0,0,0.06);
            }
            .voz-show-btn:hover { background: #4a7abf; color: #fff; border-color: #4a7abf; }
            .voz-show-btn:active { background: #3a6aaf; border-color: #3a6aaf; }
            .voz-quote-hidden { display: none !important; }
            .voz-quote-bar {
                display: flex;
                align-items: center;
                gap: 6px;
                padding: 4px 10px;
                font-size: 11.5px;
                font-family: system-ui, sans-serif;
                color: #9a8060;
                background: #f9f5ee;
                border: 1px solid #e0d5c0;
                border-radius: 4px;
                margin: 4px 0;
                cursor: default;
            }
            .voz-quote-bar .voz-label { color: #9a8060; }
            .voz-quote-bar .voz-username { color: #7a6040; font-weight: 600; }
            .voz-quote-bar .voz-days {
                color: #b07840;
                font-size: 11px;
                font-weight: 500;
                background: #ecdfc8;
                padding: 1px 6px;
                border-radius: 3px;
            }
            .voz-quote-bar .voz-show-btn { margin-left: auto; }
        `;
        document.head.appendChild(style);
    }

    // ───────────────────────── ẨN QUOTE ─────────────────────────
    function collapseQuotesForUser(userId, fallbackUsername, joinedTs) {
        document.querySelectorAll('.bbCodeBlock--quote[data-attributes]').forEach(quoteEl => {
            if (quoteEl.dataset.vozQuoteHidden) return;
            if (getQuoteMemberId(quoteEl) !== userId) return;

            const quotedUsername = quoteEl.dataset.quote || fallbackUsername;

            quoteEl.dataset.vozQuoteHidden = '1';
            quoteEl.classList.add('voz-quote-hidden');

            const bar = buildBar({
                className: 'voz-quote-bar',
                label: 'Quote từ tài khoản mới',
                username: quotedUsername,
                joinedTs,
                iconSize: 10
            });

            bar.querySelector('.voz-show-btn').addEventListener('click', () => {
                bar.remove();
                quoteEl.classList.remove('voz-quote-hidden');
                delete quoteEl.dataset.vozQuoteHidden;
                quoteEl.dataset.vozQuoteShown = '1';
            });

            quoteEl.parentNode.insertBefore(bar, quoteEl);
        });
    }

    // ───────────────────────── ẨN POST ─────────────────────────
    function collapsePost(messageEl, userId, joinedTs) {
        if (messageEl.querySelector(':scope > .voz-notice-bar')) return;
        if (messageEl.dataset.vozPostShown) return;

        const username = getUsernameFromMessage(messageEl, userId);
        const contentChildren = Array.from(messageEl.children);
        contentChildren.forEach(child => {
            child.style.display = 'none';
            child.dataset.vozHidden = '1';
        });

        const bar = buildBar({
            className: 'voz-notice-bar',
            label: 'Tài khoản mới',
            username,
            joinedTs,
            iconSize: 11
        });

        bar.querySelector('.voz-show-btn').addEventListener('click', () => {
            bar.style.opacity = '0';
            bar.style.transition = 'opacity 0.15s';
            setTimeout(() => {
                bar.remove();
                messageEl.dataset.vozPostShown = '1';
                contentChildren.forEach(child => {
                    if (child.dataset.vozHidden) {
                        child.style.display = '';
                        delete child.dataset.vozHidden;
                    }
                });
            }, 150);
        });

        messageEl.insertBefore(bar, messageEl.firstChild);
    }

    // ───────────────────────── ẨN THREAD (DANH SÁCH) ─────────────────────────
    function collapseThread(itemEl, userId, joinedTs) {
        if (itemEl.dataset.vozThreadHidden || itemEl.dataset.vozThreadShown) return;
        itemEl.dataset.vozThreadHidden = '1';

        if (HIDE_THREAD_COMPLETELY) {
            itemEl.style.display = 'none';
            return;
        }

        const username = getThreadAuthor(itemEl)?.username || `#${userId}`;
        const children = Array.from(itemEl.children);
        children.forEach(c => {
            c.style.display = 'none';
            c.dataset.vozHidden = '1';
        });

        const bar = buildBar({
            className: 'voz-notice-bar',
            label: 'Thread từ tài khoản mới',
            username,
            joinedTs,
            iconSize: 11
        });

        bar.querySelector('.voz-show-btn').addEventListener('click', () => {
            bar.remove();
            delete itemEl.dataset.vozThreadHidden;
            itemEl.dataset.vozThreadShown = '1';
            children.forEach(c => {
                if (c.dataset.vozHidden) {
                    c.style.display = '';
                    delete c.dataset.vozHidden;
                }
            });
        });

        itemEl.insertBefore(bar, itemEl.firstChild);
    }

    // ───────────────────────── ÁP DỤNG CHO 1 USER ─────────────────────────
    function hideContentByUserId(userId, joinedTs) {
        let username = null;

        document.querySelectorAll('.message').forEach(messageEl => {
            const author = getAuthorInfo(messageEl);
            if (author?.userId === userId) {
                username = username || author.username;
                collapsePost(messageEl, userId, joinedTs);
            }
        });

        document.querySelectorAll('.structItem--thread').forEach(itemEl => {
            const author = getThreadAuthor(itemEl);
            if (author?.userId === userId) {
                username = username || author.username;
                collapseThread(itemEl, userId, joinedTs);
            }
        });

        collapseQuotesForUser(userId, username || `#${userId}`, joinedTs);
    }

    // ───────────────────────── LẤY NGÀY THAM GIA ─────────────────────────
    function applyJoined(userId, joinedTs) {
        sessionCache[userId] = { joinedTs };
        if (isNewAccount(joinedTs)) hideContentByUserId(userId, joinedTs);
    }

    function processNext() {
        if (queue.length === 0 || activeRequests >= MAX_CONCURRENT) return;
        const { userId, username } = queue.shift();
        activeRequests++;

        fetch(`/u/${encodeURIComponent(normalizeUsername(username))}.${userId}/`, { credentials: 'same-origin' })
            .then(r => r.text())
            .then(html => {
                const doc = new DOMParser().parseFromString(html, 'text/html');
                const joinedDt = Array.from(doc.querySelectorAll('.pairs dt'))
                    .find(dt => dt.textContent.trim() === 'Joined');
                const timeEl = joinedDt?.nextElementSibling?.querySelector('time');
                const joinedTs = parseInt(timeEl?.dataset.timestamp, 10);

                if (!joinedTs || isNaN(joinedTs)) {
                    sessionCache[userId] = { joinedTs: 0 };
                    return;
                }

                persistent[userId] = joinedTs;
                savePersistent();
                applyJoined(userId, joinedTs);
            })
            .catch(() => { sessionCache[userId] = { joinedTs: 0 }; })
            .finally(() => {
                activeRequests--;
                processNext();
            });
    }

    function enqueue(userId, username) {
        if (userId in sessionCache) {
            const cached = sessionCache[userId];
            if (cached && cached !== 'pending' && isNewAccount(cached.joinedTs)) {
                hideContentByUserId(userId, cached.joinedTs);
            }
            return;
        }

        // Đã có trong cache lâu dài -> khỏi phải fetch
        if (persistent[userId]) {
            applyJoined(userId, persistent[userId]);
            return;
        }

        sessionCache[userId] = 'pending';
        queue.push({ userId, username });
        processNext();
    }

    // ───────────────────────── QUÉT TRANG ─────────────────────────
    function scanPosts() {
        document.querySelectorAll('.message').forEach(messageEl => {
            const author = getAuthorInfo(messageEl);
            if (author) enqueue(author.userId, author.username);
        });

        document.querySelectorAll('.structItem--thread').forEach(itemEl => {
            const author = getThreadAuthor(itemEl);
            if (author) enqueue(author.userId, author.username);
        });
    }

    injectStyle();
    scanPosts();

    let scanTimer = null;
    const observer = new MutationObserver(() => {
        clearTimeout(scanTimer);
        scanTimer = setTimeout(scanPosts, 300);
    });
    observer.observe(document.body, { childList: true, subtree: true });

    console.log('[VOZ Filter v5.0] Đã khởi động');
})();
