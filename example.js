const USER_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const BADGE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CHAT_HISTORY_TTL_MS = 24 * 60 * 60 * 1000;
const USER_BATCH_SIZE = 25;
const BADGE_BATCH_SIZE = 25;
const LOOKUP_DEBOUNCE_MS = 150;
const HOVER_OFFSET_PX = 10;
const MAX_CHAT_HISTORY_MESSAGES = 200;

const CHAT_MESSAGE_SELECTOR = 'div[class*="_chatMessage_"]';
const USERNAME_SELECTOR = 'span[class*="_chatUsername_"]';
const CHAT_TEXT_SELECTOR = 'span[class*="_chatText_"]';
const CHAT_LIST_SELECTOR = ".chat-message-list";
const CHAT_SAMPLE_CONTAINER_SELECTOR = 'div[class*="_chatMessageSample_"]';
const BADGE_MARKER_SELECTOR = ".fp-badge-wrap";
const RESTORED_CHAT_SELECTOR = ".fp-restored-chat";

const extensionApi = globalThis.browser ?? globalThis.chrome;

const state = {
  pendingUsernames: new Set(),
  lookupTimerId: null,
  usersCache: new Map(),
  badgesCache: new Map(),
  hydrated: false,
  hoverCard: null,
  hideHoverTimerId: null,
  chatHistoryByPage: {},
  messageFingerprints: new Set(),
  persistChatTimerId: null,
  restoredChatRendered: false
};

main().catch((error) => {
  console.error("[floatplane-badges] fatal error", error);
});

async function main() {
  await hydrateCaches();
  renderRestoredChatHistory();
  scanChat(document.body);

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (!(node instanceof HTMLElement)) {
          continue;
        }

        scanChat(node);
      }
    }
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true
  });
}

function scanChat(root) {
  if (!(root instanceof HTMLElement)) {
    return;
  }

  const messages = root.matches(CHAT_MESSAGE_SELECTOR)
    ? [root]
    : Array.from(root.querySelectorAll(CHAT_MESSAGE_SELECTOR));

  for (const message of messages) {
    if (message.closest(CHAT_SAMPLE_CONTAINER_SELECTOR)) {
      continue;
    }

    const usernameElement = message.querySelector(USERNAME_SELECTOR);

    if (!usernameElement) {
      continue;
    }

    const username = usernameElement.textContent?.trim();
    if (!username) {
      continue;
    }

    bindHoverCard(usernameElement, username);
    message.dataset.fpBadgeUsername = username;
    cacheChatMessage(message, username);

    const cachedUser = getFreshUser(username);
    if (cachedUser?.badge) {
      renderBadge(usernameElement, cachedUser.badge);
      continue;
    }

    if (cachedUser && !cachedUser.badge) {
      continue;
    }

    queueUsernameLookup(username);
  }
}

function queueUsernameLookup(username) {
  state.pendingUsernames.add(username);

  if (state.lookupTimerId !== null) {
    return;
  }

  state.lookupTimerId = window.setTimeout(async () => {
    state.lookupTimerId = null;
    await flushUserLookupQueue();
  }, LOOKUP_DEBOUNCE_MS);
}

async function flushUserLookupQueue() {
  if (!state.pendingUsernames.size) {
    return;
  }

  const usernames = Array.from(state.pendingUsernames);
  state.pendingUsernames.clear();

  const uncached = usernames.filter((username) => !getFreshUser(username));
  if (!uncached.length) {
    return;
  }

  for (let index = 0; index < uncached.length; index += USER_BATCH_SIZE) {
    const batch = uncached.slice(index, index + USER_BATCH_SIZE);
    await fetchUsers(batch);
  }
}

async function fetchUsers(usernames) {
  const url = new URL("https://www.floatplane.com/api/v3/user/named");
  for (const username of usernames) {
    url.searchParams.append("username[]", username);
  }

  let users = [];
  try {
    const response = await fetch(url, {
      credentials: "include",
      method: "GET"
    });

    if (!response.ok) {
      console.warn("[floatplane-badges] user lookup failed", response.status);
      return;
    }

    users = await response.json();
  } catch (error) {
    console.error("[floatplane-badges] user lookup request failed", error);
    return;
  }

  const usersByUsername = new Map(
    users.map((user) => [normalizeUsername(user.username), user])
  );

  const badgeIdsToFetch = [];

  for (const requestedUsername of usernames) {
    const normalizedUsername = normalizeUsername(requestedUsername);
    const user = usersByUsername.get(normalizedUsername);
    const badgeId = user?.badges?.[0] ?? null;

    const record = {
      id: user?.id ?? null,
      username: requestedUsername,
      badgeId,
      badge: badgeId ? getFreshBadge(badgeId) : null,
      profileImageUrl: pickProfileImageUrl(user?.profileImage),
      cachedAt: Date.now()
    };

    state.usersCache.set(normalizedUsername, record);

    if (badgeId && !record.badge && !getFreshBadge(badgeId)) {
      badgeIdsToFetch.push(badgeId);
    }
  }

  await persistCaches();

  if (badgeIdsToFetch.length) {
    await fetchBadges(badgeIdsToFetch);

    for (const requestedUsername of usernames) {
      const cachedUser = getFreshUser(requestedUsername);
      if (!cachedUser?.badgeId) {
        continue;
      }

      cachedUser.badge = getFreshBadge(cachedUser.badgeId);
      state.usersCache.set(normalizeUsername(requestedUsername), cachedUser);
    }

    await persistCaches();
  }

  rerenderKnownMessages(usernames);
}

async function fetchBadges(badgeIds) {
  const uniqueBadgeIds = Array.from(
    new Set(badgeIds.filter((badgeId) => !getFreshBadge(badgeId)))
  );

  for (let index = 0; index < uniqueBadgeIds.length; index += BADGE_BATCH_SIZE) {
    const batch = uniqueBadgeIds.slice(index, index + BADGE_BATCH_SIZE);
    const url = new URL("https://www.floatplane.com/api/v3/achievement/perks");

    batch.forEach((badgeId, badgeIndex) => {
      url.searchParams.append(`ids[${badgeIndex}]`, badgeId);
    });

    try {
      const response = await fetch(url, {
        credentials: "include",
        method: "GET"
      });

      if (!response.ok) {
        console.warn("[floatplane-badges] badge lookup failed", response.status);
        continue;
      }

      const badges = await response.json();
      for (const badge of badges) {
        if (badge?.type !== "badge" || !badge?.id || !badge?.image) {
          continue;
        }

        state.badgesCache.set(badge.id, {
          id: badge.id,
          title: badge.title ?? "",
          imageUrl: pickBadgeImageUrl(badge.image),
          cachedAt: Date.now()
        });
      }
    } catch (error) {
      console.error("[floatplane-badges] badge lookup request failed", error);
    }
  }

  await persistCaches();
}

function rerenderKnownMessages(usernames) {
  const wanted = new Set(usernames.map(normalizeUsername));
  const messages = document.querySelectorAll(CHAT_MESSAGE_SELECTOR);

  for (const message of messages) {
    const usernameElement = message.querySelector(USERNAME_SELECTOR);
    if (!usernameElement) {
      continue;
    }

    const username = usernameElement.textContent?.trim();
    if (!username || !wanted.has(normalizeUsername(username))) {
      continue;
    }

    const cachedUser = getFreshUser(username);
    if (cachedUser?.badge) {
      renderBadge(usernameElement, cachedUser.badge);
    }
  }
}

function renderBadge(usernameElement, badge) {
  if (!badge?.imageUrl) {
    return;
  }

  ensureUserAnchor(usernameElement);

  const existing = usernameElement.parentElement?.querySelector(BADGE_MARKER_SELECTOR);
  if (existing) {
    const image = existing.querySelector("img");
    if (image?.getAttribute("src") === badge.imageUrl) {
      return;
    }

    existing.remove();
  }

  const wrapper = document.createElement("span");
  wrapper.className = "fp-badge-wrap";

  const image = document.createElement("img");
  image.className = "fp-badge-image";
  image.src = badge.imageUrl;
  image.alt = badge.title || "Badge";
  image.title = badge.title || "Badge";
  image.referrerPolicy = "no-referrer";
  image.setAttribute("aria-hidden", "true");

  wrapper.append(image);
  usernameElement.insertAdjacentElement("beforebegin", wrapper);
}

function bindHoverCard(usernameElement, username) {
  if (usernameElement.dataset.fpHoverBound === "true") {
    return;
  }

  usernameElement.dataset.fpHoverBound = "true";
  usernameElement.tabIndex = 0;
  usernameElement.style.cursor = "pointer";
  ensureUserAnchor(usernameElement);

  usernameElement.addEventListener("mouseenter", () => {
    showHoverCard(usernameElement, username);
  });

  usernameElement.addEventListener("focus", () => {
    showHoverCard(usernameElement, username);
  });

  usernameElement.addEventListener("mouseleave", scheduleHideHoverCard);
  usernameElement.addEventListener("blur", scheduleHideHoverCard);
}

function ensureUserAnchor(usernameElement) {
  const parent = usernameElement.parentElement;
  if (!parent || parent.classList.contains("fp-user-anchor")) {
    return parent;
  }

  parent.classList.add("fp-user-anchor");
  return parent;
}

function showHoverCard(usernameElement, username) {
  cancelHideHoverCard();

  const cachedUser = getFreshUser(username);
  if (!cachedUser) {
    queueUsernameLookup(username);
  }

  const hoverCard = ensureHoverCard();
  populateHoverCard(hoverCard, username, cachedUser);
  positionHoverCard(hoverCard, usernameElement);
  hoverCard.classList.add("is-visible");
}

function scheduleHideHoverCard() {
  cancelHideHoverCard();
  state.hideHoverTimerId = window.setTimeout(() => {
    state.hoverCard?.classList.remove("is-visible");
  }, 120);
}

function cancelHideHoverCard() {
  if (state.hideHoverTimerId === null) {
    return;
  }

  window.clearTimeout(state.hideHoverTimerId);
  state.hideHoverTimerId = null;
}

function ensureHoverCard() {
  if (state.hoverCard) {
    return state.hoverCard;
  }

  const hoverCard = document.createElement("div");
  hoverCard.className = "fp-hover-card";
  hoverCard.innerHTML = `
    <div class="fp-hover-card-header">
      <img class="fp-hover-card-avatar" alt="">
      <div class="fp-hover-card-identity">
        <div class="fp-hover-card-username"></div>
        <div class="fp-hover-card-userid"></div>
      </div>
    </div>
    <div class="fp-hover-card-badge">
      <img class="fp-hover-card-badge-image" alt="">
      <div class="fp-hover-card-badge-title"></div>
    </div>
  `;

  document.body.append(hoverCard);
  state.hoverCard = hoverCard;
  return hoverCard;
}

function populateHoverCard(hoverCard, username, userRecord) {
  const avatar = hoverCard.querySelector(".fp-hover-card-avatar");
  const usernameNode = hoverCard.querySelector(".fp-hover-card-username");
  const userIdNode = hoverCard.querySelector(".fp-hover-card-userid");
  const badgeRow = hoverCard.querySelector(".fp-hover-card-badge");
  const badgeImage = hoverCard.querySelector(".fp-hover-card-badge-image");
  const badgeTitle = hoverCard.querySelector(".fp-hover-card-badge-title");

  usernameNode.textContent = userRecord?.username ?? username;
  userIdNode.textContent = userRecord?.id ? `User ID: ${userRecord.id}` : "Loading user details...";

  if (userRecord?.profileImageUrl) {
    avatar.src = userRecord.profileImageUrl;
    avatar.style.visibility = "visible";
  } else {
    avatar.removeAttribute("src");
    avatar.style.visibility = "hidden";
  }

  if (userRecord?.badge?.imageUrl) {
    badgeImage.src = userRecord.badge.imageUrl;
    badgeImage.alt = userRecord.badge.title || "Badge";
    badgeTitle.textContent = userRecord.badge.title || "Badge";
    badgeRow.style.display = "flex";
  } else if (userRecord?.badgeId) {
    badgeImage.removeAttribute("src");
    badgeImage.alt = "";
    badgeTitle.textContent = "Loading badge...";
    badgeRow.style.display = "flex";
  } else {
    badgeRow.style.display = "none";
  }
}

function positionHoverCard(hoverCard, anchorElement) {
  hoverCard.classList.add("is-visible");

  const rect = anchorElement.getBoundingClientRect();
  const cardRect = hoverCard.getBoundingClientRect();
  const maxLeft = window.innerWidth - cardRect.width - 8;
  const maxTop = window.innerHeight - cardRect.height - 8;

  const preferredLeft = rect.left;
  const preferredTop = rect.bottom + HOVER_OFFSET_PX;

  const left = clamp(preferredLeft, 8, Math.max(8, maxLeft));
  let top = clamp(preferredTop, 8, Math.max(8, maxTop));

  if (preferredTop > maxTop) {
    top = clamp(rect.top - cardRect.height - HOVER_OFFSET_PX, 8, Math.max(8, maxTop));
  }

  hoverCard.style.left = `${left}px`;
  hoverCard.style.top = `${top}px`;
}

function getFreshUser(username) {
  const record = state.usersCache.get(normalizeUsername(username));
  if (!record) {
    return null;
  }

  if (Date.now() - record.cachedAt > USER_CACHE_TTL_MS) {
    state.usersCache.delete(normalizeUsername(username));
    return null;
  }

  if (record.badgeId && !record.badge) {
    record.badge = getFreshBadge(record.badgeId);
  }

  return record;
}

function getFreshBadge(badgeId) {
  const record = state.badgesCache.get(badgeId);
  if (!record) {
    return null;
  }

  if (Date.now() - record.cachedAt > BADGE_CACHE_TTL_MS) {
    state.badgesCache.delete(badgeId);
    return null;
  }

  return record;
}

async function hydrateCaches() {
  if (state.hydrated) {
    return;
  }

  state.hydrated = true;

  if (!extensionApi?.storage?.local) {
    return;
  }

  try {
    const stored = await storageGet(["usersCache", "badgesCache", "chatHistoryByPage"]);

    for (const [username, record] of Object.entries(stored.usersCache ?? {})) {
      state.usersCache.set(username, record);
    }

    for (const [badgeId, record] of Object.entries(stored.badgesCache ?? {})) {
      state.badgesCache.set(badgeId, record);
    }

    state.chatHistoryByPage = pruneChatHistory(stored.chatHistoryByPage ?? {});
    seedKnownMessageFingerprints();
  } catch (error) {
    console.error("[floatplane-badges] cache hydration failed", error);
  }
}

async function persistCaches() {
  if (!extensionApi?.storage?.local) {
    return;
  }

  try {
    await storageSet({
      usersCache: Object.fromEntries(state.usersCache),
      badgesCache: Object.fromEntries(state.badgesCache),
      chatHistoryByPage: state.chatHistoryByPage
    });
  } catch (error) {
    console.error("[floatplane-badges] cache persistence failed", error);
  }
}

function cacheChatMessage(messageElement, username) {
  if (messageElement.dataset.fpRestoredMessage === "true") {
    return;
  }

  const pageKey = getPageCacheKey();
  const payload = extractChatPayload(messageElement);
  if (!payload?.plainText) {
    return;
  }

  const fingerprint = createMessageFingerprint(pageKey, username, payload.plainText);
  if (state.messageFingerprints.has(fingerprint)) {
    return;
  }

  state.messageFingerprints.add(fingerprint);

  const existingHistory = Array.isArray(state.chatHistoryByPage[pageKey]?.messages)
    ? state.chatHistoryByPage[pageKey].messages
    : [];

  const nextHistory = [
    ...existingHistory,
    {
      username,
      plainText: payload.plainText,
      chatHtml: payload.chatHtml,
      usernameClassName: payload.usernameClassName,
      cachedAt: Date.now()
    }
  ].slice(-MAX_CHAT_HISTORY_MESSAGES);

  state.chatHistoryByPage[pageKey] = {
    updatedAt: Date.now(),
    messages: nextHistory
  };

  schedulePersistCaches();
}

function renderRestoredChatHistory() {
  if (state.restoredChatRendered) {
    return;
  }

  const pageKey = getPageCacheKey();
  const history = state.chatHistoryByPage[pageKey];
  if (!history?.messages?.length) {
    return;
  }

  const chatContainer = findChatContainer();
  if (!chatContainer) {
    window.setTimeout(renderRestoredChatHistory, 250);
    return;
  }

  if (chatContainer.querySelector(RESTORED_CHAT_SELECTOR)) {
    state.restoredChatRendered = true;
    return;
  }

  const restoredBlock = document.createElement("div");
  restoredBlock.className = "fp-restored-chat";

  const label = document.createElement("div");
  label.className = "fp-restored-chat-label";
  label.textContent = "Restored from last refresh";
  restoredBlock.append(label);

  for (const entry of history.messages) {
    restoredBlock.append(createRestoredMessageElement(entry));
  }

  chatContainer.prepend(restoredBlock);
  state.restoredChatRendered = true;
  scanChat(restoredBlock);
}

function createRestoredMessageElement(entry) {
  const message = document.createElement("div");
  message.className = "_chatMessage_w8ptp_9 fp-restored-message";
  message.dataset.fpRestoredMessage = "true";

  const userInfo = document.createElement("span");
  const username = document.createElement("span");
  const text = document.createElement("span");

  userInfo.className = "_chatUserInfo_w8ptp_23";
  username.className = entry.usernameClassName || "_chatUsername_w8ptp_33 fp-restored-username";
  text.className = "_chatText_w8ptp_42";

  username.textContent = entry.username;
  if (!username.className.includes("fp-restored-username")) {
    username.className = `${username.className} fp-restored-username`.trim();
  }

  text.innerHTML = entry.chatHtml || `<span class="_textRegular_w8ptp_64"></span>`;

  userInfo.append(username);
  message.append(userInfo, text);

  return message;
}

function findChatContainer() {
  return document.querySelector(CHAT_LIST_SELECTOR);
}

function extractChatPayload(messageElement) {
  const usernameElement = messageElement.querySelector(USERNAME_SELECTOR);
  const textElement = messageElement.querySelector(CHAT_TEXT_SELECTOR);
  const plainText = textElement?.textContent?.trim() ?? "";
  const chatHtml = textElement?.innerHTML?.trim() ?? "";
  const usernameClassName = usernameElement?.className?.trim() ?? "_chatUsername_w8ptp_33";

  return {
    plainText,
    chatHtml,
    usernameClassName
  };
}

function createMessageFingerprint(pageKey, username, text) {
  return `${pageKey}::${normalizeUsername(username)}::${text.trim()}`;
}

function getPageCacheKey() {
  return window.location.pathname;
}

function pruneChatHistory(chatHistoryByPage) {
  const now = Date.now();
  const next = {};

  for (const [pageKey, record] of Object.entries(chatHistoryByPage)) {
    if (!record?.updatedAt || now - record.updatedAt > CHAT_HISTORY_TTL_MS) {
      continue;
    }

    const messages = Array.isArray(record.messages)
      ? record.messages.filter(
          (message) =>
            message?.username &&
            (message?.plainText || message?.chatHtml) &&
            message?.cachedAt &&
            now - message.cachedAt <= CHAT_HISTORY_TTL_MS
        )
      : [];

    if (!messages.length) {
      continue;
    }

    next[pageKey] = {
      updatedAt: record.updatedAt,
      messages: messages.slice(-MAX_CHAT_HISTORY_MESSAGES)
    };
  }

  return next;
}

function seedKnownMessageFingerprints() {
  for (const [pageKey, record] of Object.entries(state.chatHistoryByPage)) {
    for (const message of record.messages ?? []) {
      state.messageFingerprints.add(
        createMessageFingerprint(pageKey, message.username, message.plainText || message.chatHtml || "")
      );
    }
  }
}

function schedulePersistCaches() {
  if (state.persistChatTimerId !== null) {
    return;
  }

  state.persistChatTimerId = window.setTimeout(async () => {
    state.persistChatTimerId = null;
    await persistCaches();
  }, 250);
}

function pickBadgeImageUrl(image) {
  const childImages = Array.isArray(image.childImages) ? image.childImages : [];
  const preferred = childImages.find((child) => child.width === 28);
  return preferred?.path ?? childImages[0]?.path ?? image.path ?? "";
}

function pickProfileImageUrl(image) {
  if (!image) {
    return "";
  }

  const childImages = Array.isArray(image.childImages) ? image.childImages : [];
  const preferred = childImages.find((child) => child.width === 100);
  return preferred?.path ?? childImages[0]?.path ?? image.path ?? "";
}

function normalizeUsername(username) {
  return username.trim().toLowerCase();
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function storageGet(keys) {
  if (typeof globalThis.browser !== "undefined") {
    return globalThis.browser.storage.local.get(keys);
  }

  return new Promise((resolve, reject) => {
    globalThis.chrome.storage.local.get(keys, (result) => {
      const maybeError = globalThis.chrome.runtime?.lastError;
      if (maybeError) {
        reject(new Error(maybeError.message));
        return;
      }

      resolve(result);
    });
  });
}

function storageSet(value) {
  if (typeof globalThis.browser !== "undefined") {
    return globalThis.browser.storage.local.set(value);
  }

  return new Promise((resolve, reject) => {
    globalThis.chrome.storage.local.set(value, () => {
      const maybeError = globalThis.chrome.runtime?.lastError;
      if (maybeError) {
        reject(new Error(maybeError.message));
        return;
      }

      resolve();
    });
  });
}
