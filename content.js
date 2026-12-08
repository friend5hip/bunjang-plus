const STORAGE_CACHE_KEY = 'bunjangShipping';
const CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12시간
const MAX_CACHE_ENTRIES = 5000;
const CACHE_PRUNE_COUNT = 1000;
const CACHE_SAVE_DEBOUNCE_MS = 1500;

const BASE_CONCURRENCY = 4;
const MIN_CONCURRENCY = 1;
const MIN_START_INTERVAL_MS = 80;
const MAX_RETRIES = 2;
const MAX_BACKOFF_MS = 15000;

let userSettings = {
    showTotalFixedPrice: true,
    enableAdblock: true
};

// ==========================================
// 1. 캐시 매니저 (경량 포맷 + TTL + 디바운스 배치 저장)
// ==========================================
let shippingCache = {};
let cacheDirty = false;
let cacheSaveTimer = null;
const negativeCache = new Set(); // 404/존재하지 않는 상품 세션 내 재요청 방지

/**
 * API 응답 또는 기존 캐시 객체를 경량 포맷으로 정규화합니다.
 * { f: 0|1, d?: number, g?: number, c?: number, t: number }
 */
function toCompactCacheEntry(trade, timestamp = Date.now()) {
    const entry = {
        f: trade?.freeShipping ? 1 : 0,
        t: timestamp
    };
    const specs = trade?.shippingSpecs;
    if (!entry.f && specs) {
        if (specs.DEFAULT?.fee > 0) entry.d = specs.DEFAULT.fee;
        if (specs.GS_HALF_PRICE?.fee > 0) entry.g = specs.GS_HALF_PRICE.fee;
        if (specs.CU_THRIFTY?.fee > 0) entry.c = specs.CU_THRIFTY.fee;
    }
    return entry;
}

/**
 * 경량 캐시 엔트리를 렌더러용 trade 객체로 복원합니다.
 */
function fromCompactCacheEntry(entry) {
    if (!entry) return null;
    // 레거시 포맷 호환
    if (entry.trade) {
        return entry;
    }
    const shippingSpecs = {};
    if (entry.d > 0) shippingSpecs.DEFAULT = { fee: entry.d };
    if (entry.g > 0) shippingSpecs.GS_HALF_PRICE = { fee: entry.g };
    if (entry.c > 0) shippingSpecs.CU_THRIFTY = { fee: entry.c };

    return {
        trade: {
            freeShipping: entry.f === 1,
            shippingSpecs
        }
    };
}

function getCachedProduct(productId) {
    const entry = shippingCache[productId];
    if (!entry) return null;

    if (typeof entry.t === 'number' && Date.now() - entry.t > CACHE_TTL_MS) {
        delete shippingCache[productId];
        cacheDirty = true;
        scheduleCacheFlush();
        return null;
    }
    return fromCompactCacheEntry(entry);
}

function pruneCacheIfNeeded() {
    const keys = Object.keys(shippingCache);
    if (keys.length <= MAX_CACHE_ENTRIES) return;

    const now = Date.now();
    // 1차: 만료 항목 우선 제거
    for (const key of keys) {
        const entry = shippingCache[key];
        if (typeof entry.t === 'number' && now - entry.t > CACHE_TTL_MS) {
            delete shippingCache[key];
        }
    }

    const remainingKeys = Object.keys(shippingCache);
    if (remainingKeys.length <= MAX_CACHE_ENTRIES) return;

    // 2차: 오래된 순으로 일부(CACHE_PRUNE_COUNT)만 제거
    remainingKeys.sort((a, b) => (shippingCache[a].t || 0) - (shippingCache[b].t || 0));
    const deleteCount = Math.min(CACHE_PRUNE_COUNT, remainingKeys.length - MAX_CACHE_ENTRIES + CACHE_PRUNE_COUNT);
    for (let i = 0; i < deleteCount; i++) {
        delete shippingCache[remainingKeys[i]];
    }
}

function flushCacheToStorage() {
    if (cacheSaveTimer) {
        clearTimeout(cacheSaveTimer);
        cacheSaveTimer = null;
    }
    if (!cacheDirty) return;

    cacheDirty = false;
    try {
        pruneCacheIfNeeded();
        chrome.storage.local.set({ [STORAGE_CACHE_KEY]: shippingCache });
    } catch (e) {
        if (e.message?.includes('Extension context invalidated')) {
            console.warn('[번개장터 플러스] Extension reloaded. Storage save bypassed until page refresh.');
        } else {
            console.error('[번개장터 플러스] Cache save error:', e);
        }
    }
}

function scheduleCacheFlush() {
    if (cacheSaveTimer) return;
    cacheSaveTimer = setTimeout(flushCacheToStorage, CACHE_SAVE_DEBOUNCE_MS);
}

function saveProductCache(productId, trade) {
    shippingCache[productId] = toCompactCacheEntry(trade);
    cacheDirty = true;
    scheduleCacheFlush();
}

// 페이지 이탈/백그라운드 전환 시 미저장 캐시 즉시 반영
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
        flushCacheToStorage();
    }
});
window.addEventListener('pagehide', flushCacheToStorage);

// ==========================================
// 2. 가격 포맷팅 및 뱃지 렌더링
// ==========================================
function formatPrice(price) {
    return price.toLocaleString() + ' 원';
}

function getPriceText(fee, originalPrice) {
    if (userSettings.showTotalFixedPrice) {
        return formatPrice(originalPrice + fee);
    }
    return `+${fee.toLocaleString()}원`;
}

function findPriceElement(card) {
    const infoContainer = card.querySelector('div:nth-child(2)');
    if (infoContainer) {
        const priceRow = infoContainer.querySelector('div:nth-child(2)');
        if (priceRow) {
            const el = priceRow.querySelector('div:first-child');
            if (el && /^[0-9,]+원?$/.test(el.textContent.trim())) {
                return el;
            }
        }
    }

    const allNodes = card.querySelectorAll('div, span, p, strong, em');
    for (const node of allNodes) {
        const text = node.textContent.trim();
        if (node.childElementCount === 0 && text && /^[0-9]+(,[0-9]{3})*원?$/.test(text)) {
            return node;
        }
    }
    return null;
}

function injectPriceBadges(card, originalPrice, product) {
    const priceDiv = findPriceElement(card);
    if (!priceDiv) return;

    let wrapper = card.querySelector('.bj-custom-price-container');
    if (wrapper) wrapper.remove();

    wrapper = document.createElement('div');
    wrapper.className = 'bj-custom-price-container';

    const createBadge = (typeClass, labelParts, priceText) => {
        const b = document.createElement('span');
        b.className = `bj-custom-price-text ${typeClass}`;

        const parts = typeof labelParts === 'string'
            ? [{ text: labelParts, class: 'bj-label' }]
            : labelParts;

        parts.forEach(part => {
            const l = document.createElement('span');
            l.className = part.class || 'bj-label';
            l.textContent = part.text;
            b.appendChild(l);
        });

        const p = document.createElement('span');
        p.className = 'bj-price';
        p.textContent = ` ${priceText}`;

        b.appendChild(p);
        return b;
    };

    const specs = product.trade?.shippingSpecs || {};
    const isFree = product.trade?.freeShipping || false;

    if (isFree) {
        const label = userSettings.showTotalFixedPrice ? '' : '무료배송';
        const price = userSettings.showTotalFixedPrice ? formatPrice(originalPrice) : '';
        wrapper.appendChild(createBadge('free-shipping', label, price));
    } else {
        if (specs.DEFAULT && specs.DEFAULT.fee > 0) {
            wrapper.appendChild(createBadge('normal-shipping', '일반', getPriceText(specs.DEFAULT.fee, originalPrice)));

            const br = document.createElement('div');
            br.style.flexBasis = '100%';
            br.style.height = '0';
            wrapper.appendChild(br);
        }

        const gsFee = specs.GS_HALF_PRICE?.fee || 0;
        const cuFee = specs.CU_THRIFTY?.fee || 0;
        const hasGS = gsFee > 0;
        const hasCU = cuFee > 0;

        if (hasGS || hasCU) {
            if (hasGS && hasCU) {
                wrapper.appendChild(createBadge('gs-cu-shipping', [
                    { text: 'GS반값', class: 'bj-label gs-label' },
                    { text: ' • ', class: 'bj-label separator' },
                    { text: 'CU반값', class: 'bj-label cu-label' }
                ], getPriceText(gsFee, originalPrice)));
            } else if (hasGS) {
                wrapper.appendChild(createBadge('gs-shipping', 'GS반값', getPriceText(gsFee, originalPrice)));
            } else {
                wrapper.appendChild(createBadge('cu-shipping', 'CU반값', getPriceText(cuFee, originalPrice)));
            }
        }

        if (wrapper.children.length === 0) {
            wrapper.appendChild(createBadge('unknown-shipping', '배송비별도', ''));
        }
    }

    const priceRow = priceDiv.parentElement;
    if (priceRow) {
        priceRow.style.flexWrap = 'wrap';
        priceRow.style.height = 'auto';
        priceRow.appendChild(wrapper);

        const infoContainer = priceRow.parentElement;
        if (infoContainer) {
            infoContainer.style.height = 'auto';
        }

        const aTag = card.tagName === 'A' ? card : card.closest('a');
        if (aTag) {
            aTag.style.height = 'auto';
        }
    } else {
        priceDiv.insertAdjacentElement('afterend', wrapper);
    }
}

// ==========================================
// 3. 경량 API + 폴백 + 적응형 동시성 스케줄러
// ==========================================
let fetchQueue = []; // [{ productId, card, originalPrice, retries }]
const queuedCardSet = new Set();
const visibleCards = new Set();
const inFlightMap = new Map(); // productId -> Promise<Object|null>
let pageAbortController = new AbortController();

let activeWorkers = 0;
let currentConcurrency = BASE_CONCURRENCY;
let consecutiveSuccesses = 0;
let rateLimitStreak = 0;
let cooldownUntil = 0;
let lastStartTime = 0;
let pumpTimer = null;

function getCardProductId(card) {
    const aTag = card.tagName === 'A' ? card : card.closest('a');
    if (!aTag || !aTag.href) return null;
    const pidMatch = aTag.href.match(/\/products\/(\d+)/);
    return pidMatch ? pidMatch[1] : null;
}

class HttpStatusError extends Error {
    constructor(status, retryAfterMs = 0) {
        super(`API Response Error: ${status}`);
        this.status = status;
        this.retryAfterMs = retryAfterMs;
    }
}

function parseRetryAfterMs(response) {
    const header = response.headers?.get('Retry-After');
    if (!header) return 0;
    const seconds = Number(header);
    if (!Number.isNaN(seconds) && seconds > 0) {
        return Math.min(seconds * 1000, MAX_BACKOFF_MS);
    }
    return 0;
}

async function fetchProductDetail(productId, signal) {
    const v1Url = `https://api.bunjang.co.kr/api/pms/v1/products/${productId}/detail/web`;
    const v1Res = await fetch(v1Url, { credentials: 'omit', signal });

    if (v1Res.status === 404 || v1Res.status === 410) {
        negativeCache.add(productId);
        return null;
    }
    if (!v1Res.ok) {
        throw new HttpStatusError(v1Res.status, parseRetryAfterMs(v1Res));
    }

    const v1Json = await v1Res.json();
    const v1Product = v1Json?.data?.product;
    if (v1Product && v1Product.trade) {
        return v1Product;
    }

    // 스키마 불일치 시 기존 v3 엔드포인트로 폴백
    const v3Url = `https://api.bunjang.co.kr/api/pms/v3/products-detail/${productId}?viewerUid=-1`;
    const v3Res = await fetch(v3Url, { credentials: 'omit', signal });

    if (v3Res.status === 404 || v3Res.status === 410) {
        negativeCache.add(productId);
        return null;
    }
    if (!v3Res.ok) {
        throw new HttpStatusError(v3Res.status, parseRetryAfterMs(v3Res));
    }

    const v3Json = await v3Res.json();
    return v3Json?.data?.product || null;
}

function getOrCreateInFlightFetch(productId) {
    if (inFlightMap.has(productId)) {
        return inFlightMap.get(productId);
    }

    const signal = pageAbortController.signal;
    const promise = fetchProductDetail(productId, signal)
        .then((product) => {
            if (product?.trade) {
                saveProductCache(productId, product.trade);
            }
            rateLimitStreak = 0;
            consecutiveSuccesses++;
            if (consecutiveSuccesses >= 8 && currentConcurrency < BASE_CONCURRENCY) {
                currentConcurrency++;
                consecutiveSuccesses = 0;
            }
            return product;
        })
        .catch((err) => {
            if (err.name === 'AbortError') {
                return null;
            }
            consecutiveSuccesses = 0;
            if (err instanceof HttpStatusError && (err.status === 429 || err.status >= 500)) {
                rateLimitStreak++;
                currentConcurrency = Math.max(MIN_CONCURRENCY, Math.floor(currentConcurrency / 2));
                const expBackoff = Math.min(1000 * Math.pow(2, rateLimitStreak - 1), MAX_BACKOFF_MS);
                const delay = Math.max(err.retryAfterMs || 0, expBackoff);
                cooldownUntil = Math.max(cooldownUntil, Date.now() + delay);
            }
            throw err;
        })
        .finally(() => {
            inFlightMap.delete(productId);
        });

    inFlightMap.set(productId, promise);
    return promise;
}

function popNextQueueItem() {
    // 1) 유효하지 않거나 DOM에서 분리된 항목 정리
    const validItems = [];
    for (const item of fetchQueue) {
        if (!item.card.isConnected || getCardProductId(item.card) !== item.productId) {
            queuedCardSet.delete(item.card);
            visibleCards.delete(item.card);
            continue;
        }
        if (item.card.dataset.bmcProcessed === item.productId) {
            queuedCardSet.delete(item.card);
            continue;
        }
        validItems.push(item);
    }
    fetchQueue = validItems;

    if (fetchQueue.length === 0) return null;

    // 2) 현재 뷰포트에 보이는 카드를 최우선(화면 상단순)으로 선택
    let bestIdx = -1;
    let bestTop = Infinity;

    for (let i = 0; i < fetchQueue.length; i++) {
        const item = fetchQueue[i];
        if (!visibleCards.has(item.card)) continue;

        const top = item.card.getBoundingClientRect().top;
        if (top < bestTop) {
            bestTop = top;
            bestIdx = i;
        }
    }

    // 뷰포트 내 대기 카드가 없으면 오프스크린 카드는 보류 (스크롤 재진입 시 Observer가 다시 활성화)
    if (bestIdx === -1) return null;

    const [selected] = fetchQueue.splice(bestIdx, 1);
    queuedCardSet.delete(selected.card);
    return selected;
}

function schedulePump(delayMs = 0) {
    if (pumpTimer) return;
    pumpTimer = setTimeout(() => {
        pumpTimer = null;
        pumpFetchQueue();
    }, delayMs);
}

function pumpFetchQueue() {
    if (fetchQueue.length === 0) return;

    const now = Date.now();
    if (now < cooldownUntil) {
        schedulePump(cooldownUntil - now);
        return;
    }

    while (activeWorkers < currentConcurrency) {
        const sinceLastStart = Date.now() - lastStartTime;
        if (sinceLastStart < MIN_START_INTERVAL_MS) {
            schedulePump(MIN_START_INTERVAL_MS - sinceLastStart);
            return;
        }

        const item = popNextQueueItem();
        if (!item) return;

        // 시작 직전 캐시 재확인 (동일 PID 다른 카드가 방금 완료했을 수 있음)
        const cached = getCachedProduct(item.productId);
        if (cached) {
            finalizeCardWithProduct(item.card, item.productId, item.originalPrice, cached);
            continue;
        }
        if (negativeCache.has(item.productId)) {
            item.card.dataset.bmcProcessed = item.productId;
            productObserver.unobserve(item.card);
            visibleCards.delete(item.card);
            continue;
        }

        activeWorkers++;
        lastStartTime = Date.now();

        getOrCreateInFlightFetch(item.productId)
            .then((product) => {
                if (!item.card.isConnected || getCardProductId(item.card) !== item.productId) {
                    return;
                }
                if (product) {
                    finalizeCardWithProduct(item.card, item.productId, item.originalPrice, product);
                } else {
                    item.card.dataset.bmcProcessed = item.productId;
                    productObserver.unobserve(item.card);
                    visibleCards.delete(item.card);
                }
            })
            .catch((err) => {
                if (
                    item.retries < MAX_RETRIES &&
                    item.card.isConnected &&
                    getCardProductId(item.card) === item.productId &&
                    err instanceof HttpStatusError &&
                    (err.status === 429 || err.status >= 500)
                ) {
                    item.retries++;
                    enqueueFetchItem(item);
                } else {
                    console.error(`[번개장터 플러스] API Error (${item.productId}):`, err);
                }
            })
            .finally(() => {
                activeWorkers--;
                pumpFetchQueue();
            });
    }
}

function enqueueFetchItem(item) {
    if (queuedCardSet.has(item.card)) return;
    queuedCardSet.add(item.card);
    fetchQueue.push(item);
}

function finalizeCardWithProduct(card, productId, originalPrice, product) {
    card.dataset.bmcProcessed = productId;
    injectPriceBadges(card, originalPrice, product);
    productObserver.unobserve(card);
    visibleCards.delete(card);
}

// ==========================================
// 4. 뷰포트 지연 로딩 및 카드 처리
// ==========================================
const productObserver = new IntersectionObserver((entries) => {
    let shouldPump = false;
    for (const entry of entries) {
        const card = entry.target;
        if (entry.isIntersecting) {
            visibleCards.add(card);
            const pid = getCardProductId(card);
            if (pid && card.dataset.bmcProcessed !== pid) {
                processProductCardInternal(card);
                shouldPump = true;
            }
        } else {
            visibleCards.delete(card);
        }
    }
    if (shouldPump) {
        pumpFetchQueue();
    }
}, { root: null, rootMargin: '0px 0px 300px 0px', threshold: 0 });

function processProductCard(card) {
    const productId = getCardProductId(card);
    if (!productId) return;

    if (card.dataset.bmcObserved === productId) return;
    card.dataset.bmcObserved = productId;

    const rect = card.getBoundingClientRect();
    const isVisible = rect.top <= (window.innerHeight + 300) && rect.bottom >= -300;

    if (isVisible) {
        visibleCards.add(card);
        processProductCardInternal(card);
    }
    // 아직 처리 완료되지 않은 카드는 이탈/재진입 추적을 위해 계속 관찰
    if (card.dataset.bmcProcessed !== productId) {
        productObserver.observe(card);
    }
}

function processProductCardInternal(card) {
    const productId = getCardProductId(card);
    if (!productId) return;
    if (card.dataset.bmcProcessed === productId) return;

    const oldContainer = card.querySelector('.bj-custom-price-container');
    if (oldContainer) {
        oldContainer.remove();
    }

    const priceElement = findPriceElement(card);
    if (!priceElement) return;

    const val = parseInt(priceElement.textContent.replace(/[^0-9]/g, ''), 10);
    if (isNaN(val)) return;

    // 1) 캐시 히트 시 즉시 렌더링 (0ms)
    const cached = getCachedProduct(productId);
    if (cached) {
        finalizeCardWithProduct(card, productId, val, cached);
        return;
    }

    if (negativeCache.has(productId)) {
        card.dataset.bmcProcessed = productId;
        productObserver.unobserve(card);
        visibleCards.delete(card);
        return;
    }

    // 2) 이미 동일 PID가 요청 중이면 중복 큐잉 없이 해당 Promise 구독
    if (inFlightMap.has(productId)) {
        inFlightMap.get(productId)
            .then((product) => {
                if (product && card.isConnected && getCardProductId(card) === productId) {
                    finalizeCardWithProduct(card, productId, val, product);
                }
            })
            .catch(() => {});
        return;
    }

    // 3) 큐에 등록 후 워커 가동
    enqueueFetchItem({
        productId,
        card,
        originalPrice: val,
        retries: 0
    });
    pumpFetchQueue();
}

// ==========================================
// 5. 광고 카드 처리 및 DOM 감시 (증분 스캔)
// ==========================================
function removeAdCards(root = document) {
    if (!userSettings.enableAdblock) return;

    const spans = root.querySelectorAll ? root.querySelectorAll('span') : [];
    for (const span of spans) {
        if (span.childElementCount === 0 && span.textContent.trim() === '광고') {
            const aTag = span.closest('a');
            if (aTag && !aTag.classList.contains('bj-ad-blind')) {
                aTag.classList.add('bj-ad-blind');
            }
        }
    }
}

function isExtensionMutationNode(node) {
    if (node.nodeType !== Node.ELEMENT_NODE) return false;
    return node.classList?.contains('bj-custom-price-container') ||
        node.classList?.contains('bj-custom-price-text');
}

function initDomObserver() {
    const domObserver = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            for (const node of mutation.addedNodes) {
                if (node.nodeType !== Node.ELEMENT_NODE) continue;
                if (isExtensionMutationNode(node)) continue;

                if (node.tagName === 'A' && node.href && node.href.includes('/products/')) {
                    processProductCard(node);
                } else {
                    const cards = node.querySelectorAll("a[href*='/products/']");
                    cards.forEach(processProductCard);
                }

                if (userSettings.enableAdblock) {
                    if (node.tagName === 'SPAN' && node.childElementCount === 0 && node.textContent.trim() === '광고') {
                        const aTag = node.closest('a');
                        if (aTag && !aTag.classList.contains('bj-ad-blind')) {
                            aTag.classList.add('bj-ad-blind');
                        }
                    } else {
                        removeAdCards(node);
                    }
                }
            }
        }
    });

    domObserver.observe(document.body, { childList: true, subtree: true });
}

// ==========================================
// 6. 초기화, 설정 변경 및 SPA 라우팅 대응
// ==========================================
function init() {
    if (userSettings.enableAdblock) {
        removeAdCards(document);
    }

    const cards = document.querySelectorAll("a[href*='/products/']");
    cards.forEach(processProductCard);

    if (!window.bmcObserverInitialized) {
        initDomObserver();
        window.bmcObserverInitialized = true;
    }
}

function resetForNavigation() {
    pageAbortController.abort();
    pageAbortController = new AbortController();

    fetchQueue = [];
    queuedCardSet.clear();
    visibleCards.clear();

    if (pumpTimer) {
        clearTimeout(pumpTimer);
        pumpTimer = null;
    }
}

chrome.storage.onChanged.addListener((changes, namespace) => {
    if (namespace !== 'local') return;

    if (changes.showTotalFixedPrice !== undefined) {
        userSettings.showTotalFixedPrice = changes.showTotalFixedPrice.newValue;
        const processedCards = document.querySelectorAll('[data-bmc-processed]');
        processedCards.forEach(card => {
            const productId = card.dataset.bmcProcessed;
            const cached = getCachedProduct(productId);
            const priceEl = findPriceElement(card);
            if (cached && priceEl) {
                const val = parseInt(priceEl.textContent.replace(/[^0-9]/g, ''), 10);
                if (!isNaN(val)) {
                    injectPriceBadges(card, val, cached);
                    return;
                }
            }
            card.removeAttribute('data-bmc-processed');
            card.removeAttribute('data-bmc-observed');
        });
        init();
    }

    if (changes.enableAdblock !== undefined) {
        userSettings.enableAdblock = changes.enableAdblock.newValue;
        if (userSettings.enableAdblock) {
            removeAdCards(document);
        } else {
            document.querySelectorAll('.bj-ad-blind').forEach(ad => ad.classList.remove('bj-ad-blind'));
        }
    }
});

async function bootstrap() {
    try {
        const stored = await chrome.storage.local.get({
            showTotalFixedPrice: true,
            enableAdblock: true,
            [STORAGE_CACHE_KEY]: {}
        });

        userSettings.showTotalFixedPrice = stored.showTotalFixedPrice;
        userSettings.enableAdblock = stored.enableAdblock;

        if (stored[STORAGE_CACHE_KEY] && typeof stored[STORAGE_CACHE_KEY] === 'object') {
            shippingCache = stored[STORAGE_CACHE_KEY];
        }
    } catch (e) {
        console.warn('[번개장터 플러스] Could not load initial storage:', e);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
}

bootstrap();

let lastHref = location.href;
let lastSearch = location.search;

function handleUrlChange() {
    if (location.href !== lastHref || location.search !== lastSearch) {
        lastHref = location.href;
        lastSearch = location.search;
        resetForNavigation();
        setTimeout(init, 150);
    }
}

window.addEventListener('popstate', handleUrlChange);
setInterval(handleUrlChange, 800);
