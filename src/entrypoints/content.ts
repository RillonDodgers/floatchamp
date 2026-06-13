const USER_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const BADGE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const USER_BATCH_SIZE = 25;
const BADGE_BATCH_SIZE = 25;
const LOOKUP_DEBOUNCE_MS = 150;
const BADGES_ENABLED_KEY = 'badgesEnabled';
const BTTV_EMOTES_ENABLED_KEY = 'bttvEmotesEnabled';
const BTTV_GLOBAL_EMOTES_URL = 'https://api.betterttv.net/3/cached/emotes/global';

const CHAT_MESSAGE_SELECTOR = 'div[class*="_chatMessage_"]';
const USERNAME_SELECTOR = 'span[class*="_chatUsername_"]';
const CHAT_TEXT_SELECTOR = 'span[class*="_chatText_"]';
const CHAT_SAMPLE_CONTAINER_SELECTOR = 'div[class*="_chatMessageSample_"]';
const BADGE_MARKER_SELECTOR = ".fp-badge-wrap";
const CHAT_EMOTE_PICKER_SELECTOR = 'div[class*="_chatEmotePicker_"]';
const CHAT_EMOTE_PICKER_HEADER_SELECTOR = 'div[class*="_container_"]';
const CHAT_EMOTE_PICKER_LIST_SELECTOR = 'div[class*="_emoteContainer_"]';
const CHAT_EMOTE_PICKER_ITEM_SELECTOR = 'div[class*="_emote_"]';
const CHAT_SETTINGS_PANEL_SELECTOR = 'div[class*="_chatSettingsPanel_"]';
const CHAT_SETTINGS_SECTION_SELECTOR = 'div[class*="_settingsSection_"]';
const CHAT_SETTINGS_SECTION_TITLE_CLASS = '_settingsSectionTitle_1ux7b_34';
const CHAT_CHECKBOX_INPUT_CLASS = '_checkboxInput_1bemd_1';
const CHAT_CHECKBOX_INDICATOR_CLASS = '_indicator_1bemd_15';
const CHAT_CHECKBOX_LABEL_CLASS = '_label_1bemd_44';
const EXTENSION_SETTINGS_SECTION_SELECTOR = '.fp-extension-settings';
const EXTENSION_SETTINGS_STYLE_ID = 'floatchamp-settings-style';

type BadgeRecord = {
  id: string;
  title: string;
  imageUrl: string;
  cachedAt: number;
};

type UserRecord = {
  id: string | null;
  username: string;
  badgeId: string | null;
  badge: BadgeRecord | null;
  cachedAt: number;
};

type BttvEmoteRecord = {
  id: string;
  code: string;
  imageType: string;
  animated: boolean;
};

type StorageShape = {
  badgesEnabled?: boolean;
  bttvEmotesEnabled?: boolean;
  usersCache?: Record<string, UserRecord>;
  badgesCache?: Record<string, BadgeRecord>;
};

const state = {
  badgesEnabled: true,
  bttvEmotesEnabled: true,
  pendingUsernames: new Set<string>(),
  lookupTimerId: null as number | null,
  usersCache: new Map<string, UserRecord>(),
  badgesCache: new Map<string, BadgeRecord>(),
  bttvGlobalEmotes: new Map<string, BttvEmoteRecord>(),
  bttvLoadPromise: null as Promise<void> | null,
  originalChatNodes: new WeakMap<HTMLElement, Node[]>(),
  observedPickers: new WeakSet<HTMLElement>(),
  hydrated: false,
};

export default defineContentScript({
  matches: ['*://*.floatplane.com/*'],
  async main() {
    await hydrateCaches();
    bindStorageListener();
    if (state.bttvEmotesEnabled) {
      void ensureBttvGlobalEmotes().then(() => {
        restoreBttvMessages(document.body);
        scanChat(document.body);
        syncBttvEmotePickers(document.body);
      });
    }
    ensureExtensionSettingsStyles();
    ensureExtensionSettingsSection(document.body);
    scanChat(document.body);
    syncBttvEmotePickers(document.body);

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node instanceof HTMLElement) {
            ensureExtensionSettingsSection(node);
            scanChat(node);
            syncBttvEmotePickers(node);
          }
        }
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
    });
  },
});

function scanChat(root: HTMLElement) {
  const messages = root.matches(CHAT_MESSAGE_SELECTOR)
    ? [root]
    : Array.from(root.querySelectorAll<HTMLElement>(CHAT_MESSAGE_SELECTOR));

  for (const message of messages) {
    if (message.closest(CHAT_SAMPLE_CONTAINER_SELECTOR)) {
      continue;
    }

    const usernameElement = message.querySelector<HTMLElement>(USERNAME_SELECTOR);
    const username = usernameElement?.textContent?.trim();
    const textElement = message.querySelector<HTMLElement>(CHAT_TEXT_SELECTOR);

    if (textElement) {
      syncBttvMessage(textElement);
    }

    if (!usernameElement || !username) {
      continue;
    }

    if (state.badgesEnabled) {
      const cachedUser = getFreshUser(username);
      if (cachedUser?.badge) {
        renderBadge(usernameElement, cachedUser.badge);
        continue;
      }

      if (cachedUser) {
        continue;
      }

      queueUsernameLookup(username);
    }
  }
}

function queueUsernameLookup(username: string) {
  if (!state.badgesEnabled) {
    return;
  }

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
  if (!state.badgesEnabled || !state.pendingUsernames.size) {
    return;
  }

  const usernames = Array.from(state.pendingUsernames);
  state.pendingUsernames.clear();

  const uncached = usernames.filter((username) => !getFreshUser(username));
  if (!uncached.length) {
    return;
  }

  for (let index = 0; index < uncached.length; index += USER_BATCH_SIZE) {
    await fetchUsers(uncached.slice(index, index + USER_BATCH_SIZE));
  }
}

async function fetchUsers(usernames: string[]) {
  if (!state.badgesEnabled) {
    return;
  }

  const url = new URL("https://www.floatplane.com/api/v3/user/named");
  for (const username of usernames) {
    url.searchParams.append("username[]", username);
  }

  let users: Array<{ id?: string; username?: string; badges?: string[] }> = [];

  try {
    const response = await fetch(url, {
      credentials: "include",
      method: "GET",
    });

    if (!response.ok) {
      console.warn("[floatchamp] user lookup failed", response.status);
      return;
    }

    users = await response.json();
  } catch (error) {
    console.error("[floatchamp] user lookup request failed", error);
    return;
  }

  const usersByUsername = new Map(
    users.map((user) => [normalizeUsername(user.username ?? ""), user]),
  );

  const badgeIdsToFetch: string[] = [];

  for (const requestedUsername of usernames) {
    const user = usersByUsername.get(normalizeUsername(requestedUsername));
    const badgeId = user?.badges?.[0] ?? null;

    const record: UserRecord = {
      id: user?.id ?? null,
      username: requestedUsername,
      badgeId,
      badge: badgeId ? getFreshBadge(badgeId) : null,
      cachedAt: Date.now(),
    };

    state.usersCache.set(normalizeUsername(requestedUsername), record);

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

async function fetchBadges(badgeIds: string[]) {
  if (!state.badgesEnabled) {
    return;
  }

  const uniqueBadgeIds = Array.from(
    new Set(badgeIds.filter((badgeId) => !getFreshBadge(badgeId))),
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
        method: "GET",
      });

      if (!response.ok) {
        console.warn("[floatchamp] badge lookup failed", response.status);
        continue;
      }

      const badges: Array<{
        type?: string;
        id?: string;
        title?: string;
        image?: { path?: string; childImages?: Array<{ width?: number; path?: string }> };
      }> = await response.json();

      for (const badge of badges) {
        if (badge.type !== "badge" || !badge.id || !badge.image) {
          continue;
        }

        state.badgesCache.set(badge.id, {
          id: badge.id,
          title: badge.title ?? "",
          imageUrl: pickBadgeImageUrl(badge.image),
          cachedAt: Date.now(),
        });
      }
    } catch (error) {
      console.error("[floatchamp] badge lookup request failed", error);
    }
  }

  await persistCaches();
}

function rerenderKnownMessages(usernames: string[]) {
  if (!state.badgesEnabled) {
    return;
  }

  const wanted = new Set(usernames.map(normalizeUsername));
  const messages = document.querySelectorAll<HTMLElement>(CHAT_MESSAGE_SELECTOR);

  for (const message of messages) {
    const usernameElement = message.querySelector<HTMLElement>(USERNAME_SELECTOR);
    const username = usernameElement?.textContent?.trim();
    if (!usernameElement || !username || !wanted.has(normalizeUsername(username))) {
      continue;
    }

    const cachedUser = getFreshUser(username);
    if (cachedUser?.badge) {
      renderBadge(usernameElement, cachedUser.badge);
    }
  }
}

function renderBadge(usernameElement: HTMLElement, badge: BadgeRecord) {
  if (!badge.imageUrl) {
    return;
  }

  const parent = usernameElement.parentElement;
  if (!parent) {
    return;
  }

  const existing = parent.querySelector(BADGE_MARKER_SELECTOR);
  if (existing) {
    const image = existing.querySelector("img");
    if (image?.getAttribute("src") === badge.imageUrl) {
      return;
    }

    existing.remove();
  }

  const wrapper = document.createElement("span");
  wrapper.className = "fp-badge-wrap";
  wrapper.style.display = "inline-flex";
  wrapper.style.alignItems = "center";
  wrapper.style.marginRight = "0.35rem";
  wrapper.style.verticalAlign = "text-bottom";

  const image = document.createElement("img");
  image.className = "fp-badge-image";
  image.src = badge.imageUrl;
  image.alt = badge.title || "Badge";
  image.title = badge.title || "Badge";
  image.referrerPolicy = "no-referrer";
  image.setAttribute("aria-hidden", "true");
  image.style.width = "1.2rem";
  image.style.height = "1.2rem";
  image.style.objectFit = "contain";

  wrapper.append(image);
  usernameElement.insertAdjacentElement("beforebegin", wrapper);
}

function getFreshUser(username: string) {
  const key = normalizeUsername(username);
  const record = state.usersCache.get(key);
  if (!record) {
    return null;
  }

  if (Date.now() - record.cachedAt > USER_CACHE_TTL_MS) {
    state.usersCache.delete(key);
    return null;
  }

  if (record.badgeId && !record.badge) {
    record.badge = getFreshBadge(record.badgeId);
  }

  return record;
}

function getFreshBadge(badgeId: string) {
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

  try {
    const stored = await browser.storage.local.get([
      BADGES_ENABLED_KEY,
      BTTV_EMOTES_ENABLED_KEY,
      "usersCache",
      "badgesCache",
    ]) as StorageShape;

    state.badgesEnabled = stored.badgesEnabled ?? true;
    state.bttvEmotesEnabled = stored.bttvEmotesEnabled ?? true;

    for (const [username, record] of Object.entries(stored.usersCache ?? {})) {
      state.usersCache.set(username, record);
    }

    for (const [badgeId, record] of Object.entries(stored.badgesCache ?? {})) {
      state.badgesCache.set(badgeId, record);
    }
  } catch (error) {
    console.error("[floatchamp] cache hydration failed", error);
  }
}

async function persistCaches() {
  try {
    await browser.storage.local.set({
      usersCache: Object.fromEntries(state.usersCache),
      badgesCache: Object.fromEntries(state.badgesCache),
    });
  } catch (error) {
    console.error("[floatchamp] cache persistence failed", error);
  }
}

function bindStorageListener() {
  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") {
      return;
    }

    if (BTTV_EMOTES_ENABLED_KEY in changes) {
      state.bttvEmotesEnabled = (changes[BTTV_EMOTES_ENABLED_KEY].newValue as boolean | undefined) ?? true;
      syncExtensionSettingsSection();

      if (!state.bttvEmotesEnabled) {
        restoreBttvMessages(document.body);
        syncBttvEmotePickers(document.body);
      } else {
        void ensureBttvGlobalEmotes().then(() => {
          scanChat(document.body);
          syncBttvEmotePickers(document.body);
        });
      }
    }

    if (BADGES_ENABLED_KEY in changes) {
      state.badgesEnabled = (changes[BADGES_ENABLED_KEY].newValue as boolean | undefined) ?? true;
      syncExtensionSettingsSection();

      if (!state.badgesEnabled) {
        state.pendingUsernames.clear();

        if (state.lookupTimerId !== null) {
          window.clearTimeout(state.lookupTimerId);
          state.lookupTimerId = null;
        }

        clearRenderedBadges();
        return;
      }

      scanChat(document.body);
    }
  });
}

function clearRenderedBadges() {
  document.querySelectorAll(BADGE_MARKER_SELECTOR).forEach((node) => node.remove());
}

function syncBttvMessage(textElement: HTMLElement) {
  if (!state.originalChatNodes.has(textElement)) {
    state.originalChatNodes.set(
      textElement,
      Array.from(textElement.childNodes, (node) => node.cloneNode(true)),
    );
  }

  if (!state.bttvEmotesEnabled) {
    restoreOriginalChatText(textElement);
    return;
  }

  void renderBttvEmotes(textElement);
}

async function renderBttvEmotes(textElement: HTMLElement) {
  if (textElement.dataset.fpBttvRendered === 'true') {
    return;
  }

  await ensureBttvGlobalEmotes();

  const originalNodes = state.originalChatNodes.get(textElement);
  if (!originalNodes) {
    return;
  }

  const temp = document.createElement('span');
  temp.replaceChildren(...originalNodes.map((node) => node.cloneNode(true)));

  const walker = document.createTreeWalker(temp, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];

  let currentNode = walker.nextNode();
  while (currentNode) {
    if (currentNode.textContent?.trim()) {
      textNodes.push(currentNode as Text);
    }
    currentNode = walker.nextNode();
  }

  for (const textNode of textNodes) {
    const replacement = buildBttvFragment(textNode.textContent ?? '', textElement.ownerDocument);
    if (replacement) {
      textNode.replaceWith(replacement);
    }
  }

  textElement.replaceChildren(...Array.from(temp.childNodes));
  textElement.dataset.fpBttvRendered = 'true';
}

function buildBttvFragment(text: string, documentRef: Document) {
  const parts = text.split(/(\s+)/);
  let replaced = false;
  const fragment = documentRef.createDocumentFragment();

  for (const part of parts) {
    const match = matchBttvToken(part);
    if (match) {
      const emote = state.bttvGlobalEmotes.get(match.token);
      if (emote) {
        if (match.leading) {
          fragment.append(documentRef.createTextNode(match.leading));
        }
        fragment.append(createBttvImage(emote, documentRef));
        if (match.trailing) {
          fragment.append(documentRef.createTextNode(match.trailing));
        }
        replaced = true;
        continue;
      }
    }

    fragment.append(documentRef.createTextNode(part));
  }

  return replaced ? fragment : null;
}

function createBttvImage(emote: BttvEmoteRecord, documentRef: Document) {
  const image = documentRef.createElement('img');
  image.className = 'fp-bttv-emote';
  image.src = `https://cdn.betterttv.net/emote/${emote.id}/2x`;
  image.alt = emote.code;
  image.title = emote.code;
  image.loading = 'lazy';
  image.style.display = 'inline-block';
  image.style.height = '1.6em';
  image.style.maxWidth = 'none';
  image.style.verticalAlign = 'middle';
  image.style.margin = '0 0.08em';
  return image;
}

function restoreBttvMessages(root: HTMLElement) {
  const textElements = root.matches(CHAT_TEXT_SELECTOR)
    ? [root]
    : Array.from(root.querySelectorAll<HTMLElement>(CHAT_TEXT_SELECTOR));

  for (const textElement of textElements) {
    restoreOriginalChatText(textElement);
  }
}

function restoreOriginalChatText(textElement: HTMLElement) {
  const originalNodes = state.originalChatNodes.get(textElement);
  if (!originalNodes) {
    return;
  }

  textElement.replaceChildren(...originalNodes.map((node) => node.cloneNode(true)));

  delete textElement.dataset.fpBttvRendered;
}

async function ensureBttvGlobalEmotes() {
  if (state.bttvGlobalEmotes.size) {
    return;
  }

  if (state.bttvLoadPromise) {
    await state.bttvLoadPromise;
    return;
  }

  state.bttvLoadPromise = loadBttvGlobalEmotes();
  await state.bttvLoadPromise;
  state.bttvLoadPromise = null;
}

async function loadBttvGlobalEmotes() {
  try {
    const response = await fetch(BTTV_GLOBAL_EMOTES_URL, {
      method: 'GET',
    });

    if (!response.ok) {
      console.warn('[floatchamp] bttv global emote lookup failed', response.status);
      return;
    }

    const emotes = await response.json() as BttvEmoteRecord[];
    for (const emote of emotes) {
      if (!emote?.id || !emote?.code) {
        continue;
      }

      state.bttvGlobalEmotes.set(emote.code, emote);
    }
  } catch (error) {
    console.error('[floatchamp] bttv global emote lookup request failed', error);
  }
}

function matchBttvToken(part: string) {
  if (!part || /^\s+$/.test(part)) {
    return null;
  }

  if (state.bttvGlobalEmotes.has(part)) {
    return {
      leading: '',
      token: part,
      trailing: '',
    };
  }

  const match = part.match(/^([("'[{<]*)(.*?)([)\]}'".,!?:;>]+)?$/);
  if (!match) {
    return null;
  }

  const [, leading = '', token = '', trailing = ''] = match;
  if (!token || !state.bttvGlobalEmotes.has(token)) {
    return null;
  }

  return {
    leading,
    token,
    trailing,
  };
}

function syncBttvEmotePickers(root: HTMLElement) {
  const pickers = root.matches(CHAT_EMOTE_PICKER_SELECTOR)
    ? [root]
    : Array.from(root.querySelectorAll<HTMLElement>(CHAT_EMOTE_PICKER_SELECTOR));

  for (const picker of pickers) {
    observeBttvEmotePicker(picker);
    syncBttvEmotePicker(picker);
  }
}

function syncBttvEmotePicker(picker: HTMLElement) {
  const nativeList = picker.querySelector<HTMLElement>(CHAT_EMOTE_PICKER_LIST_SELECTOR);
  if (!nativeList) {
    return;
  }

  const existingItems = Array.from(nativeList.querySelectorAll<HTMLElement>('[data-fp-bttv-code]'));
  if (!state.bttvEmotesEnabled) {
    existingItems.forEach((item) => item.remove());
    return;
  }

  if (!state.bttvGlobalEmotes.size) {
    return;
  }

  appendBttvPickerItems(nativeList, picker.ownerDocument);
}

function observeBttvEmotePicker(picker: HTMLElement) {
  if (state.observedPickers.has(picker)) {
    return;
  }

  state.observedPickers.add(picker);

  picker.addEventListener('click', () => {
    window.setTimeout(() => syncBttvEmotePicker(picker), 0);
  });

  const observer = new MutationObserver(() => {
    syncBttvEmotePicker(picker);
  });

  observer.observe(picker, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class'],
  });
}

function appendBttvPickerItems(nativeList: HTMLElement, documentRef: Document) {
  if (nativeList.querySelector('[data-fp-bttv-code]')) {
    return;
  }

  const nativeItem = nativeList.querySelector<HTMLElement>(CHAT_EMOTE_PICKER_ITEM_SELECTOR);
  const itemClassName = nativeItem?.className || 'fp-bttv-picker-emote';

  const emotes = Array.from(state.bttvGlobalEmotes.values()).sort((left, right) => left.code.localeCompare(right.code));
  for (const emote of emotes) {
    const item = documentRef.createElement('div');
    item.className = itemClassName;
    item.title = emote.code;
    item.dataset.fpBttvCode = emote.code;

    const image = documentRef.createElement('img');
    image.src = `https://cdn.betterttv.net/emote/${emote.id}/2x`;
    image.alt = emote.code;
    image.loading = 'lazy';

    item.append(image);
    item.addEventListener('click', () => {
      insertEmoteCodeIntoChatInput(item, emote.code);
    });

    nativeList.append(item);
  }
}

function insertEmoteCodeIntoChatInput(scope: HTMLElement, code: string) {
  const input = scope.closest(CHAT_EMOTE_PICKER_SELECTOR)?.parentElement?.querySelector<HTMLElement>('textarea, input[type="text"], [contenteditable="true"]');
  if (!input) {
    return;
  }

  if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
    const currentValue = input.value;
    const nextValue = currentValue && !/\s$/.test(currentValue)
      ? `${currentValue} ${code}`
      : `${currentValue}${code}`;
    input.focus();
    input.value = nextValue;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }

  const currentText = input.textContent ?? '';
  const nextText = currentText && !/\s$/.test(currentText)
    ? `${currentText} ${code}`
    : `${currentText}${code}`;
  input.focus();
  input.textContent = nextText;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function ensureExtensionSettingsStyles() {
  if (document.getElementById(EXTENSION_SETTINGS_STYLE_ID)) {
    return;
  }

  const style = document.createElement('style');
  style.id = EXTENSION_SETTINGS_STYLE_ID;
  style.textContent = `
    .fp-extension-settings {
      margin-bottom: 12px;
      padding-bottom: 12px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    }
    .fp-extension-settings .fp-setting-subtitle {
      margin: 0 0 12px;
      color: #9ba3af;
      font-size: 12px;
      line-height: 1.4;
    }
  `;

  document.head.append(style);
}

function ensureExtensionSettingsSection(root: HTMLElement) {
  const panels = root.matches(CHAT_SETTINGS_PANEL_SELECTOR)
    ? [root]
    : Array.from(root.querySelectorAll<HTMLElement>(CHAT_SETTINGS_PANEL_SELECTOR));

  for (const panel of panels) {
    const existingSection = panel.querySelector<HTMLElement>(EXTENSION_SETTINGS_SECTION_SELECTOR);
    if (existingSection) {
      const firstNativeSection = panel.querySelector<HTMLElement>(`${CHAT_SETTINGS_SECTION_SELECTOR}:not(${EXTENSION_SETTINGS_SECTION_SELECTOR})`);
      if (firstNativeSection && existingSection.previousElementSibling !== null) {
        panel.insertBefore(existingSection, firstNativeSection);
      }
      syncExtensionSettingsSection(panel);
      continue;
    }

    const section = document.createElement('div');
    section.className = `_settingsSection_1ux7b_31 fp-extension-settings`;
    section.append(
      createSettingsTitle(document, 'Floatchamp'),
      createSettingsSubtitle(document, 'Extension controls for badges and BTTV emotes.'),
      createSettingsToggle(document, BADGES_ENABLED_KEY, 'Show chat badges'),
      createSettingsToggle(document, BTTV_EMOTES_ENABLED_KEY, 'Render BTTV global emotes'),
    );

    bindExtensionSettingsEvents(section);
    const firstNativeSection = panel.querySelector<HTMLElement>(`${CHAT_SETTINGS_SECTION_SELECTOR}:not(${EXTENSION_SETTINGS_SECTION_SELECTOR})`);
    if (firstNativeSection) {
      panel.insertBefore(section, firstNativeSection);
    } else {
      panel.append(section);
    }
    syncExtensionSettingsSection(panel);
  }
}

function createSettingsTitle(documentRef: Document, text: string) {
  const title = documentRef.createElement('div');
  title.className = CHAT_SETTINGS_SECTION_TITLE_CLASS;
  title.textContent = text;
  return title;
}

function createSettingsSubtitle(documentRef: Document, text: string) {
  const subtitle = documentRef.createElement('p');
  subtitle.className = 'fp-setting-subtitle';
  subtitle.textContent = text;
  return subtitle;
}

function createSettingsToggle(documentRef: Document, key: string, labelText: string) {
  const label = documentRef.createElement('label');
  label.className = CHAT_CHECKBOX_INPUT_CLASS;

  const input = documentRef.createElement('input');
  input.type = 'checkbox';
  input.dataset.fpSetting = key;

  const indicator = documentRef.createElement('div');
  indicator.className = CHAT_CHECKBOX_INDICATOR_CLASS;

  const text = documentRef.createElement('span');
  text.className = CHAT_CHECKBOX_LABEL_CLASS;
  text.textContent = labelText;

  label.append(input, indicator, text);
  return label;
}

function bindExtensionSettingsEvents(section: HTMLElement) {
  const badgeToggle = section.querySelector<HTMLInputElement>(`input[data-fp-setting="${BADGES_ENABLED_KEY}"]`);
  const bttvToggle = section.querySelector<HTMLInputElement>(`input[data-fp-setting="${BTTV_EMOTES_ENABLED_KEY}"]`);

  badgeToggle?.addEventListener('change', async () => {
    await browser.storage.local.set({
      [BADGES_ENABLED_KEY]: badgeToggle.checked,
    });
  });

  bttvToggle?.addEventListener('change', async () => {
    await browser.storage.local.set({
      [BTTV_EMOTES_ENABLED_KEY]: bttvToggle.checked,
    });
  });
}

function syncExtensionSettingsSection(scope: ParentNode = document) {
  const sections = Array.from(scope.querySelectorAll<HTMLElement>(EXTENSION_SETTINGS_SECTION_SELECTOR));

  for (const section of sections) {
    const badgeToggle = section.querySelector<HTMLInputElement>(`input[data-fp-setting="${BADGES_ENABLED_KEY}"]`);
    const bttvToggle = section.querySelector<HTMLInputElement>(`input[data-fp-setting="${BTTV_EMOTES_ENABLED_KEY}"]`);

    if (badgeToggle) {
      badgeToggle.checked = state.badgesEnabled;
    }

    if (bttvToggle) {
      bttvToggle.checked = state.bttvEmotesEnabled;
    }
  }
}

function pickBadgeImageUrl(image: {
  path?: string;
  childImages?: Array<{ width?: number; path?: string }>;
}) {
  const childImages = Array.isArray(image.childImages) ? image.childImages : [];
  const preferred = childImages.find((child) => child.width === 28);
  return preferred?.path ?? childImages[0]?.path ?? image.path ?? "";
}

function normalizeUsername(username: string) {
  return username.trim().toLowerCase();
}
