(() => {
  // interception.js's exports (see window.OTD there). Absent under the remote upstream
  // interception: community notes and muted-quote recovery are then off, and users resolve
  // only from ids already persisted, through a directory of our own without lookups.
  const OTD = window.OTD;
  if (!OTD) console.warn('OTD: upstream interception.js is loaded; community notes, muted-quote recovery and new user lookups are off');
  const users = OTD?.users ?? createUserDirectory({ request: XApi, storage: localStorage, toLegacy: () => null });
  // Your lists and who's in them (src/lists.js). Views here take a username; the store keys by
  // user id, known at once for anyone whose tweet has been parsed (users.known).
  const listStore = createListStore({ request: XApi, storage: localStorage, me: users.me });
  const memberOf = (username) => listStore.memberOf(users.known(username));
  const fetchMembership = async (username) => {
    const id = await users.idFor(username);
    return id ? listStore.membership(id) : new Set();
  };
  // `listId:user` pairs removed this session. Their tweets are hidden in that list's columns at
  // once, since a re-search right after the removal still returns them for a while.
  const delisted = new Set();
  const setListMember = async (username, listId, member) => {
    const key = `${listId}:${username.toLowerCase()}`;
    member ? delisted.delete(key) : delisted.add(key);
    const id = await users.idFor(username);
    const ok = !!id && await (member ? listStore.add(id, listId) : listStore.remove(id, listId));
    if (!ok && !member) delisted.delete(key);
    return ok;
  };
  // Every live view of a user's chips (tweet popover, profile popup, hover card), so a change
  // made in any one redraws the others.
  const chipViews = new Set();
  const watchChips = (username, el, render) => chipViews.add({ username, el, render });
  listStore.subscribe((userId) => {
    for (const v of chipViews) {
      if (!v.el.isConnected) chipViews.delete(v);
      else if (userId === null || users.known(v.username) === userId) v.render();
    }
  });

  const EDIT_BOX = '.column-title-edit-box';
  const AT_RE = /(?:^|\s)@(\S+)/;
  const FROM_RE = /from:(\S+)/;
  const FROM_TOKEN_RE = /from:\S+\s*/;

  const setFilterInput = (input, newValue) => {
    if (newValue === input.value) return;
    $(input).val(newValue).trigger('uiInputSubmit');
    syncResetIcons();
  };

  // Like setFilterInput but coalesces the search: the value (and the parsed thresholds) update
  // instantly, while the actual uiInputSubmit re-query is debounced — so rapid bump/cut clicks
  // apply immediately on screen but only hit Twitter search once, ~300ms after the last click.
  // A primary-list step is mirrored to every list column, so a column scrolled off screen keeps
  // its new value but only re-queries once it scrolls into view — the ~50/15min search budget
  // goes to the on-screen columns first. Those mirrored/reset columns also wait longer
  // (BROADCAST_DELAY), so a quick run of steps on the column you're clicking re-queries them once.
  const BROADCAST_DELAY = 1500;
  const submitTimers = new WeakMap(), pendingSubmits = new WeakMap();
  const submitWhenVisible = (input) => {
    const section = input.closest('section.column');
    if (!section) return $(input).trigger('uiInputSubmit');
    pendingSubmits.get(section)?.disconnect();
    const io = new IntersectionObserver(([e]) => {
      if (e.intersectionRatio < 0.5) return;
      io.disconnect();
      pendingSubmits.delete(section);
      $(section.querySelector(EDIT_BOX) || input).trigger('uiInputSubmit');
    }, { threshold: 0.5 });
    pendingSubmits.set(section, io);
    io.observe(section);
  };
  const setFilterDebounced = (input, newValue, delay = 300) => {
    if (newValue === input.value) return;
    $(input).val(newValue);
    syncResetIcons();
    clearTimeout(submitTimers.get(input));
    submitTimers.set(input, setTimeout(() => submitWhenVisible(input), delay));
  };

  // Parse a search query's engagement thresholds into numbers (absent → 0). Covers all three
  // ladder-filtered axes: min_faves, min_retweets, min_replies.
  const engOf = (q) => ({
    fav: +((q.match(/\bmin_faves:(\d+)/i) || [])[1] || 0),
    rt: +((q.match(/\bmin_retweets:(\d+)/i) || [])[1] || 0),
    reply: +((q.match(/\bmin_replies:(\d+)/i) || [])[1] || 0),
  });

  // Rewrite a query's engagement filters: strip existing min_faves/min_retweets/min_replies
  // tokens, then re-attach them ordered by threshold, biggest first (min_replies only when > 0),
  // so the strongest floor leads and 0-valued floors trail. Ties keep the canonical
  // faves/retweets/replies order (stable sort). List columns keep the mins up front (before the
  // "list:_" id); free-text searches read better with the search term first and the filters
  // trailing. Leaves the rest untouched.
  const applyEngagement = (value, { fav, rt, reply }) => {
    const rest = value
      .replace(/\bmin_faves:\d+\s*/gi, '')
      .replace(/\bmin_retweets:\d+\s*/gi, '')
      .replace(/\bmin_replies:\d+\s*/gi, '')
      .trim();
    const mins = [['min_faves', fav], ['min_retweets', rt], ['min_replies', reply]]
      .filter(([k, v]) => k !== 'min_replies' || v > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}:${v}`)
      .join(' ');
    if (!rest) return mins;
    return /\blist:/i.test(rest) ? `${mins} ${rest}` : `${rest} ${mins}`;
  };

  // Bump/cut on a list: column collapse the query to just the engagement operators + the list id,
  // dropping any free-text terms — the canonical "min_faves:_ min_retweets:_ list:_" shape. Non-list
  // (keyword/@mention) columns keep their query text.
  const applyEngagementClean = (value, eng) => {
    const list = value.match(/\blist:\d+/i);
    return applyEngagement(list ? list[0] : value, eng);
  };

  // Twitter's search only "changes results" at discrete engagement thresholds — the same ladder
  // for faves, retweets and replies. Below 10 the rungs are hand-picked (1,2,3,4,5,6,8); from 10 up
  // each decade D contributes D, 1.5D, 2.5D … 9.5D (10 15 25 35…95, 100 150 250…950, 1000 1500…).
  // nextStep returns the smallest rung strictly above n — used to bump a threshold just past a
  // tweet's count so that tweet drops out.
  const SEED = [1, 2, 3, 4, 5, 6, 8];
  const RUNG_M = [2, 3, 5, 7, 9, 11, 13, 15, 17, 19]; // (D/2)*m → D, 1.5D, 2.5D … 9.5D per decade
  const nextStep = (n) => {
    for (const s of SEED) if (s > n) return s;
    for (let D = 10; ; D *= 10)
      for (const m of RUNG_M) { const r = (D / 2) * m; if (r > n) return r; }
  };
  // Largest ladder rung ≤ n (null below the smallest rung). The cut control halves a threshold then
  // rounds down to this rung, so each cut loosens by at least half and always lands on a rung.
  const prevRung = (n) => {
    let best = null;
    for (const s of SEED) if (s <= n) best = s;
    for (let D = 10; D <= n; D *= 10)
      for (const m of RUNG_M) { const r = (D / 2) * m; if (r <= n) best = r; else break; }
    return best;
  };

  // A retweet / reply is "worth" this many likes — the fave-equivalent weight that lets bumpColumn
  // pick the cheapest axis. These defaults are the primary list's own measured exchange rate
  // (Σlikes/Σrt, Σlikes/Σreply at its baseline filter), a starting point that any near-tie
  // recalibrates and overwrites from that same list (see resolveTie). Editable in Settings,
  // persisted to localStorage.
  const DEFAULT_WEIGHTS = { rt: 10, reply: 5 };
  const engWeights = () => {
    try { return { ...DEFAULT_WEIGHTS, ...(JSON.parse(localStorage.xlrEngWeights) || {}) }; }
    catch { return { ...DEFAULT_WEIGHTS }; }
  };

  const getUsername = (article) => {
    const link = article.querySelector('.account-summary .account-link, .tweet-header .account-link');
    return link?.getAttribute('href')?.match(/\/([^/]+)$/)?.[1] || null;
  };

  function getListId(col) {
    if (!col) return null;
    if (col.querySelector('.column-type-icon.icon-list')) {
      const heading = col.querySelector('.column-heading');
      const name = heading?.textContent.trim().toLowerCase();
      if (name) return listStore.catalog()?.find((l) => l.name.toLowerCase() === name)?.id || null;
    }
    return col.querySelector(EDIT_BOX)?.value?.match(/list:(\d+)/)?.[1] || null;
  }

  const mkSvg = (d) => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '18');
    svg.setAttribute('height', '18'); svg.setAttribute('fill', 'currentColor');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d); svg.appendChild(path); return svg;
  };
  const removeSvg = mkSvg('M14 10H3v2h11v-2zm0-4H3v2h11V6zM3 16h7v-2H3v2zm11.41 6L17 19.41 19.59 22 21 20.59 18.41 18 21 15.41 19.59 14 17 16.59 14.41 14 13 15.41 15.59 18 13 20.59 14.41 22z');
  const checkSvg = mkSvg('M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z');
  const addListSvg = mkSvg('M14 10H3v2h11v-2zm0-4H3v2h11V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM3 16h7v-2H3v2z');
  const muteSvg = mkSvg('M16.5 12A4.5 4.5 0 0 0 14 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.8 8.8 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z');
  const filterSvg = mkSvg('M10.25 3.75c-3.59 0-6.5 2.91-6.5 6.5s2.91 6.5 6.5 6.5c1.795 0 3.419-.726 4.596-1.904 1.178-1.177 1.904-2.801 1.904-4.596 0-3.59-2.91-6.5-6.5-6.5zm-8.5 6.5c0-4.694 3.806-8.5 8.5-8.5s8.5 3.806 8.5 8.5c0 1.986-.682 3.815-1.824 5.262l4.781 4.781-1.414 1.414-4.781-4.781c-1.447 1.142-3.276 1.824-5.262 1.824-4.694 0-8.5-3.806-8.5-8.5z');
  const userSearchSvg = mkSvg('M10 4c-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4-1.79-4-4-4zm0 6c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm.35 4.01C7.62 13.91 2 15.27 2 18v2h9.54c-.52-.58-.93-1.25-1.19-2H4c0-.64 3.13-2 6-2 .29 0 .58.02.88.04.4-.88 1.37-1.51 2.47-1.68-1.12-.23-2.25-.35-3-.35zm9.43 4.75c.31-.55.52-1.19.52-1.86 0-2.09-1.69-3.79-3.79-3.79S12.72 14.8 12.72 16.9s1.69 3.79 3.79 3.79c.68 0 1.31-.21 1.86-.52L21 22.53 22.53 21l-2.75-2.75zM16.5 18.9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2z');
  const plusSvg = mkSvg('M11 11V4h2v7h7v2h-7v7h-2v-7H4v-2h7z');
  const birdSvg = mkSvg('M23.643 4.937c-.835.37-1.732.62-2.675.733.962-.576 1.7-1.49 2.048-2.578-.9.534-1.897.922-2.958 1.13-.85-.904-2.06-1.47-3.4-1.47-2.572 0-4.658 2.086-4.658 4.66 0 .364.042.718.12 1.06-3.873-.195-7.304-2.05-9.602-4.868-.4.69-.63 1.49-.63 2.342 0 1.616.823 3.043 2.072 3.878-.764-.025-1.482-.234-2.11-.583v.06c0 2.257 1.605 4.14 3.737 4.568-.392.106-.803.162-1.227.162-.3 0-.593-.028-.877-.082.593 1.85 2.313 3.198 4.352 3.234-1.595 1.25-3.604 1.995-5.786 1.995-.376 0-.747-.022-1.112-.065 2.062 1.323 4.51 2.093 7.14 2.093 8.57 0 13.255-7.098 13.255-13.254 0-.2-.005-.402-.014-.602.91-.658 1.7-1.477 2.323-2.41z');
  const blockSvg = mkSvg('M12 3.75c-4.55 0-8.25 3.69-8.25 8.25 0 1.92.66 3.68 1.75 5.08L17.09 5.5C15.68 4.4 13.92 3.75 12 3.75zm6.5 3.17L6.92 18.5c1.4 1.1 3.16 1.75 5.08 1.75 4.56 0 8.25-3.69 8.25-8.25 0-1.92-.65-3.68-1.75-5.08zM1.75 12C1.75 6.34 6.34 1.75 12 1.75S22.25 6.34 22.25 12 17.66 22.25 12 22.25 1.75 17.66 1.75 12z');
  const retweetSvg = mkSvg('M4.5 3.88l4.432 4.14-1.364 1.46L5.5 7.55V16c0 1.1.896 2 2 2H13v2H7.5c-2.209 0-4-1.79-4-4V7.55L1.432 9.48.068 8.02 4.5 3.88zM16.5 6H11V4h5.5c2.209 0 4 1.79 4 4v8.45l2.068-1.93 1.364 1.46-4.432 4.14-4.432-4.14 1.364-1.46 2.068 1.93V8c0-1.1-.896-2-2-2z');
  const bumpSvg = mkSvg('M4 12l1.41 1.41L11 7.83V20h2V7.83l5.58 5.59L20 12l-8-8-8 8z');
  const cutSvg = mkSvg('M20 12l-1.41-1.41L13 16.17V4h-2v12.17l-5.58-5.59L4 12l8 8 8-8z');
  const trashSvg = mkSvg('M16 6V5.5C16 4.12 14.88 3 13.5 3h-3C9.11 3 8 4.12 8 5.5V6H3v2h1.06l.81 11.21C4.98 20.78 6.28 22 7.86 22h8.27c1.58 0 2.88-1.22 3-2.79L19.93 8H21V6h-5zm-6-.5c0-.28.22-.5.5-.5h3c.27 0 .5.22.5.5V6h-4v-.5zm7.13 13.57c-.04.53-.48.93-1 .93H7.86c-.52 0-.96-.4-1-.93L6.07 8h11.85l-.79 11.07zM9 17v-6h2v6H9zm4 0v-6h2v6h-2z');

  const mkBtn = (cls, title, svg) => {
    const btn = document.createElement('button');
    btn.className = cls;
    btn.title = title;
    btn.appendChild(svg.cloneNode(true));
    return btn;
  };

  const withBusy = (btn, cls, fn) => async (e) => {
    e.preventDefault(); e.stopPropagation();
    if (btn.classList.contains(cls)) return;
    btn.classList.add(cls);
    try { await fn(); } finally { btn.classList.remove(cls); }
  };

  const clearFromFilter = (article) => {
    const input = article.closest('.column-panel')?.querySelector(EDIT_BOX);
    if (input) setFilterInput(input, input.value.replace(FROM_TOKEN_RE, '').trim());
  };

  // Marks the action done before X confirms; the returned undo puts the button back, titled with
  // why, for when X refuses.
  const markDone = (btn, title, article) => {
    const icon = btn.firstChild;
    const undo = (why) => {
      btn.classList.remove('xlr-done');
      btn.replaceChildren(icon);
      btn.title = why;
      article.style.opacity = '';
    };
    btn.classList.add('xlr-done');
    btn.replaceChildren(checkSvg.cloneNode(true));
    btn.title = title;
    article.style.transition = 'opacity .4s';
    article.style.opacity = '0.3';
    clearFromFilter(article);
    return undo;
  };

  // Muted state mirrors TweetDeck's own client.mutes cache (keyed by user id) — the same
  // source its native dropdown trusts, so it's accurate even when the timeline API's
  // user.muting flag is stale. The author's id is known once their tweet has been parsed,
  // so this stays synchronous.
  const prefClient = () => { try { return TD.controller.clients.getPreferredClient('twitter'); } catch { return null; } };
  const isMuted = (name) => {
    const c = prefClient(), id = users.known(name);
    return !!(c && id && c.mutes[id]);
  };
  const setClientMute = (name, muted) => {
    const c = prefClient(), id = users.known(name);
    if (c && id) muted ? (c.mutes[id] = true) : (delete c.mutes[id]);
  };

  // Mute (optionally dropping them from every list of yours) and unmute, keeping TweetDeck's
  // client.mutes in step.
  const muteUser = async (username, { delist = true } = {}) => {
    if (!(await users.act(username, 'mute'))) return false;
    setClientMute(username, true);
    // In the background: the mute is what the caller waits on, the list removals can take seconds.
    if (delist) fetchMembership(username).then((ids) => { for (const listId of ids) setListMember(username, listId, false); }, () => {});
    return true;
  };

  const unmuteUser = async (username) => {
    if (!(await users.act(username, 'unmute'))) return false;
    setClientMute(username, false);
    return true;
  };

  // Acted-on pill with an Undo — "Unfollowed @user · Undo". No grace period: the action has already
  // happened, Undo just runs the reverse. Pills stack in the shared bottom-centre .otd-stack
  // (interception.js's showToast uses the same one) and dismiss after 6s or on Undo.
  let unfStack;
  const showUndo = (verb, subject, undo) => {
    if (!unfStack) {
      unfStack = document.querySelector('.otd-stack') || document.createElement('div');
      unfStack.className = 'otd-stack';
      if (!unfStack.parentNode) document.body.appendChild(unfStack);
    }
    const toast = document.createElement('div');
    toast.className = 'otd-unf';
    toast.innerHTML = '<span class="otd-unf-text"></span><button class="otd-unf-cancel">Undo</button>';
    const text = toast.querySelector('.otd-unf-text');
    text.textContent = verb + ' ';
    const b = document.createElement('b');
    b.textContent = subject;
    text.appendChild(b);
    unfStack.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('otd-unf-in'));
    const dismiss = () => {
      clearTimeout(timer);
      toast.classList.add('otd-unf-out');
      toast.addEventListener('transitionend', () => toast.remove(), { once: true });
    };
    const timer = setTimeout(dismiss, 6000);
    toast.querySelector('.otd-unf-cancel').onclick = () => { dismiss(); undo(); };
  };

  // After you drop someone from your world (delist or mute), you often want them fully gone — if you
  // still follow them, unfollow in the same gesture, with an Undo pill in case that wasn't wanted.
  const offerUnfollow = async (username, onUnfollowed) => {
    const rel = await users.relationship(username, { fresh: true });
    if (!rel.following || !(await users.act(username, 'unfollow'))) return;
    onUnfollowed?.();
    showUndo('Unfollowed', '@' + username, () => users.act(username, 'follow'));
  };

  let popover = document.createElement('div');
  popover.className = 'xlr-popover';
  popover.setAttribute('popover', 'auto');
  document.body.appendChild(popover);

  let popoverAnchor = null;

  function setItemState(item, isMember) {
    item.classList.toggle('xlr-dropdown-done', isMember);
  }

  function renderItem(name, id, username) {
    const item = document.createElement('button');
    item.className = 'xlr-dropdown-item';
    item.textContent = name;
    item.onclick = withBusy(item, 'xlr-inflight', () =>
      setListMember(username, id, !item.classList.contains('xlr-dropdown-done')));
    return item;
  }

  async function showPopover(addBtn, username) {
    if (popoverAnchor === addBtn && popover.matches(':popover-open')) {
      popover.hidePopover();
      return;
    }
    popoverAnchor = addBtn;

    popover.replaceChildren();
    const lists = listStore.catalog();
    const items = lists.map(({ name, id }) => {
      const item = renderItem(name, id, username);
      popover.appendChild(item);
      return item;
    });
    const sync = () => items.forEach((item, i) => setItemState(item, !!memberOf(username)?.has(lists[i].id)));
    for (const v of chipViews) if (v.el === popover) chipViews.delete(v);
    watchChips(username, popover, sync);
    sync();

    const rect = addBtn.getBoundingClientRect();
    Object.assign(popover.style, {
      position: 'fixed',
      right: (window.innerWidth - rect.right) + 'px',
      left: 'auto',
      top: 'auto',
      bottom: 'auto',
    });
    popover.showPopover();
    // Drop below the button; flip above only when the list would run off the bottom of the viewport
    // (and does fit above). Measured after showPopover so the real height decides, not the cap.
    const h = popover.offsetHeight;
    const up = rect.bottom + 4 + h > window.innerHeight && rect.top - 4 - h >= 0;
    popover.classList.toggle('xlr-up', up);
    if (up) popover.style.bottom = (window.innerHeight - rect.top + 4) + 'px';
    else popover.style.top = (rect.bottom + 4) + 'px';

    fetchMembership(username).then(sync, () => {});
  }

  const seen = new WeakSet();

  function process(article) {
    if (seen.has(article) || !listStore.catalog()) return;
    seen.add(article);

    const actionBar = article.querySelector('ul.tweet-actions, ul.tweet-detail-actions');
    if (!actionBar) return;
    const username = getUsername(article);
    if (!username) return;

    const col = article.closest('.column-panel');
    const listId = getListId(col);
    if (listId && (delisted.has(`${listId}:${username.toLowerCase()}`) || article.querySelector('.tweet-context .icon-retweet-filled'))) {
      article.style.display = 'none';
      return;
    }

    const isDetail = actionBar.classList.contains('tweet-detail-actions');
    const moreItem = actionBar.querySelector('[rel="actionsMenu"]')?.closest('li');
    const appendToBar = (btn) => {
      const li = document.createElement('li');
      li.className = isDetail ? 'tweet-detail-action-item' : 'tweet-action-item pull-left margin-r--10';
      li.appendChild(btn);
      if (moreItem) actionBar.insertBefore(li, moreItem);
      else actionBar.appendChild(li);
    };

    const userLower = username.toLowerCase();

    const userSearchBtn = mkBtn('xlr-user-search-btn', `Search @${username} in user column`, userSearchSvg);
    userSearchBtn.dataset.xlrUsername = userLower;
    userSearchBtn.onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      for (const input of document.querySelectorAll(EDIT_BOX)) {
        const val = input.value.trim();
        const m = val.match(AT_RE);
        if (!m) continue;
        if (m[1].toLowerCase() === userLower) return;
        const rest = val.replace(AT_RE, '').trim();
        setFilterInput(input, rest ? `${rest} @${username}` : `@${username}`);
        return;
      }
    };
    const buttons = [userSearchBtn];

    // Default order, which ties keep: user-search, filter (search columns only), add|remove, mute.
    // The bar is laid out most-clicked first at the end (byClicks, next to the click tally below).
    if (listId && col?.querySelector(EDIT_BOX)) {
      const filterBtn = mkBtn('xlr-filter-btn', `Filter by @${username}`, filterSvg);
      filterBtn.dataset.xlrUsername = userLower;
      filterBtn.onclick = (e) => {
        e.preventDefault(); e.stopPropagation();
        // Re-query: TweetDeck may re-render the header between clicks
        const input = col.querySelector(EDIT_BOX);
        if (!input) return;
        const current = input.value.trim();
        const fromMatch = current.match(FROM_RE);
        let newValue;
        if (fromMatch?.[1].toLowerCase() === userLower) newValue = current.replace(FROM_TOKEN_RE, '').trim();
        else if (fromMatch) newValue = current.replace(FROM_RE, `from:${username}`);
        else newValue = `from:${username} ${current}`;
        setFilterInput(input, newValue);
      };
      buttons.push(filterBtn);
    }

    if (listId) {
      const removeBtn = mkBtn('xlr-remove-btn', 'Remove from list', removeSvg);
      // Done at once; X takes a second or more to confirm, and puts the button back if it refuses.
      removeBtn.onclick = async (e) => {
        e.preventDefault(); e.stopPropagation();
        if (removeBtn.classList.contains('xlr-done')) return;
        const undo = markDone(removeBtn, `Removed @${username}`, article);
        if (!(await setListMember(username, listId, false))) return undo(`Couldn’t remove @${username}. Try again`);
        // Removing from the primary list resets the other list columns, as their reset icons would;
        // removing from a secondary list resets just that column to the primary's search.
        const [primary, ...followers] = listSearchCols();
        if (primary?.contains(col)) {
          for (const c of followers) {
            const input = c.querySelector(EDIT_BOX);
            setFilterDebounced(input, resetTarget(input.value), BROADCAST_DELAY);
          }
        } else {
          const input = col.querySelector(EDIT_BOX);
          if (input) setFilterInput(input, resetTarget(input.value));
        }
        offerUnfollow(username, () => { removeBtn.title = `Removed & unfollowed @${username}`; });
      };
      buttons.push(removeBtn);
    } else {
      const addBtn = mkBtn('xlr-add-btn', 'Add to list', addListSvg);
      addBtn.onmouseenter = () => fetchMembership(username);
      addBtn.onmousedown = () => { addBtn._wasOpen = popover.matches(':popover-open'); };
      addBtn.onclick = (e) => {
        e.preventDefault(); e.stopPropagation();
        if (!addBtn._wasOpen) showPopover(addBtn, username);
      };
      buttons.push(addBtn);
    }

    const muteBtn = mkBtn('xlr-mute-btn', 'Mute & remove from lists', muteSvg);
    const syncMuteBtn = () => {
      const muted = isMuted(username);
      muteBtn.classList.toggle('xlr-muted', muted);
      muteBtn.title = muted ? `Unmute @${username}` : 'Mute & remove from lists';
    };
    syncMuteBtn();
    // Both ways show at once; a refusal puts the button back.
    muteBtn.onclick = withBusy(muteBtn, 'xlr-busy', async () => {
      if (isMuted(username)) {
        muteBtn.classList.remove('xlr-muted');
        await unmuteUser(username);
        return syncMuteBtn();
      }
      const undo = markDone(muteBtn, `Muted @${username}`, article);
      if (!await muteUser(username)) return undo(`Couldn’t mute @${username}. Try again`);
      offerUnfollow(username, () => { muteBtn.title = `Muted & unfollowed @${username}`; });
    });
    buttons.push(muteBtn);

    // Most-clicked first; the least used takes over the ⋯ menu's slot.
    buttons.sort(byClicks);
    if (moreItem) moreItem.replaceChildren(buttons.pop());
    buttons.forEach(appendToBar);
  }

  function makeChip(listId, username) {
    const name = listStore.name(listId) || 'List';
    const chip = document.createElement('span');
    chip.className = 'xlr-prf-chip';
    chip.appendChild(document.createTextNode(name));
    const x = document.createElement('button');
    x.className = 'xlr-prf-chip-x';
    x.textContent = '×';
    x.title = `Remove from ${name}`;
    x.onclick = withBusy(chip, 'xlr-inflight', () => setListMember(username, listId, false));
    chip.appendChild(x);
    return chip;
  }

  // Stateful pill toggle (Mute/Block/Retweets): fills when active, click flips it. Passing an
  // icon renders it icon-only and swaps `title` instead of text. onToggle(active) performs the
  // REST call for the current state and returns success; .set() syncs the authoritative state.
  function makeToggle(cls, label, onLabel, active, onToggle, icon) {
    const btn = document.createElement('button');
    btn.className = `xlr-prf-toggle ${cls}`;
    if (icon) btn.appendChild(icon);
    const sync = () => {
      btn.classList.toggle('xlr-on', active);
      icon ? (btn.title = active ? onLabel : label) : (btn.textContent = active ? onLabel : label);
    };
    sync();
    btn.onclick = withBusy(btn, 'xlr-inflight', async () => {
      if (await onToggle(active)) { active = !active; sync(); }
    });
    return { btn, set: (a) => { active = a; sync(); } };
  }

  // Surface list membership directly in the profile popup (the only place .prf-actions
  // appears), mirroring the tweet action bar: chips for the lists the user is already in
  // (removable via the ×), plus an "Add to list" button that opens the shared popover.
  // Also replace the native launcher grid with a compact actions row: a "View tweets"
  // button (proxying the hidden native Tweets launcher) and Mute/Block toggles.
  function processProfile(actions) {
    if (seen.has(actions) || !listStore.catalog()) return;
    const unameEl = actions.closest('.prf')?.querySelector('.username');
    const username = unameEl?.firstChild?.textContent?.trim().replace(/^@/, '');
    if (!username) return;
    seen.add(actions);

    // The numeric id is right on the actions menu, so seed the cache and skip the lookup.
    const domId = actions.querySelector('.js-user-actions-menu[data-user-id]')?.dataset.userId;
    if (domId) users.learn({ [domId]: username });

    const section = document.createElement('div');
    // A cached membership renders at once (and refreshes below); only an unseen user's row loads.
    section.className = memberOf(username) ? 'xlr-prf-lists' : 'xlr-prf-lists xlr-prf-loading';
    const chips = document.createElement('div');
    chips.className = 'xlr-prf-chips';
    const addBtn = document.createElement('button');
    addBtn.className = 'xlr-prf-add-btn';
    addBtn.append(plusSvg.cloneNode(true), document.createTextNode('Add to list'));
    // Chips and Add to list wrap together on the left; View tweets holds the top-right corner.
    const main = document.createElement('div');
    main.className = 'xlr-prf-lists-main';
    main.append(chips, addBtn);
    section.append(main);

    // A chip that wraps onto a new line would shove the centred popup in one frame; glide the row
    // to its new height instead, as the Followed-by row does.
    const glide = (mutate) => {
      const h0 = section.offsetHeight;
      mutate();
      const h1 = section.offsetHeight;
      if (h0 === h1 || !section.isConnected || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      section.animate({ height: [`${h0}px`, `${h1}px`], overflow: ['clip', 'clip'] },
        { duration: 220, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
    };

    let first = true;
    const renderChips = () => glide(() => {
      const ids = memberOf(username) || new Set();
      for (const chip of chips.children) {
        if (ids.has(chip.dataset.listId) || chip.classList.contains('xlr-hc-chip-leaving')) continue;
        chip.classList.add('xlr-hc-chip-leaving');
        setTimeout(() => glide(() => chip.remove()), 180);
      }
      for (const id of ids) {
        if (chips.querySelector(`[data-list-id="${id}"]:not(.xlr-hc-chip-leaving)`)) continue;
        const chip = makeChip(id, username);
        chip.dataset.listId = id;
        if (!first) chip.classList.add('xlr-hc-chip-new');
        chips.appendChild(chip);
      }
      first = false;
    });
    renderChips();
    watchChips(username, section, renderChips);

    addBtn.onmouseenter = () => fetchMembership(username);
    addBtn.onmousedown = () => { addBtn._wasOpen = popover.matches(':popover-open'); };
    addBtn.onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      if (!addBtn._wasOpen) showPopover(addBtn, username);
    };

    const cols = actions.querySelector('.js-profile-columns');
    const place = (el) => cols ? actions.insertBefore(el, cols) : actions.appendChild(el);
    place(section);

    // View tweets (replacing the launcher grid, hidden via CSS) ends the lists row.
    const viewBtn = document.createElement('button');
    viewBtn.className = 'xlr-prf-view';
    viewBtn.append(birdSvg.cloneNode(true), document.createTextNode('View tweets'));
    viewBtn.onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      // Proxy the native Tweets launcher (still in the DOM) so TweetDeck opens the column.
      actions.querySelector('.lst-profile li[data-type="tweets"] a')?.click();
    };
    section.append(viewBtn);

    const mute = makeToggle('xlr-prf-mute', 'Mute', 'Unmute', isMuted(username),
      (active) => active ? unmuteUser(username) : muteUser(username, { delist: false }), muteSvg.cloneNode(true));
    // Follow replaces TweetDeck's eight-state native group (hidden in xlr.css) with the same pill as
    // Mute/Block, beside them right of the avatar. Unfollowing is immediate — re-following is one
    // click. Skipped on your own profile, where native shows "Edit profile" instead.
    const followState = actions.querySelector('.prf-follow-state');
    const selfName = (() => { try { return TD.storage.accountController.getPreferredAccount('twitter').getUsername().toLowerCase(); } catch { return null; } })();
    const follow = followState && username.toLowerCase() !== selfName &&
      makeToggle('xlr-prf-follow', 'Follow', 'Following', false, async (active) => {
        if (!active) {
          if (!(await users.act(username, 'follow'))) return false;
          const rel = await users.relationship(username);
          applyFollow(rel.following || rel.following_requested ? rel : { following: true });
          return false;   // applyFollow already set the state
        }
        const ok = await users.act(username, 'unfollow');
        if (ok) follow.btn.classList.remove('xlr-requested');
        return ok;
      });
    const applyFollow = (rel) => {
      if (!follow) return;
      const requested = !!rel.following_requested && !rel.following;
      follow.set(!!rel.following || requested);
      follow.btn.classList.toggle('xlr-requested', requested);
      if (requested) follow.btn.textContent = 'Requested';
      follow.btn.hidden = !!rel.blocking;   // can't follow someone you block
    };
    if (follow) follow.btn.classList.add('xlr-loading');
    const header = actions.closest('.prf').querySelector('.prf-header');
    // No banner: TweetDeck falls back to a noise texture; collapse it to a short strip (xlr.css).
    header.classList.toggle('xlr-prf-nobanner', !header.style.backgroundImage.includes('profile_banners'));
    // An empty location would leave a stray "·" before "Joined".
    const loc = header.querySelector('.location');
    if (loc && !loc.textContent.trim()) loc.remove();

    // Replaces TweetDeck's "Followed by A, B, C and more." with the hovercard's counted row. It arrives
    // ~400ms after the popup, so it sits in a 0fr grid track that grows open (xlr.css) instead of
    // shoving the centred popup in one frame.
    const known = document.createElement('div');
    known.className = 'xlr-hc-known xlr-prf-known';
    const knownClip = document.createElement('div');
    knownClip.className = 'xlr-prf-known-clip';
    knownClip.append(known);
    const knownWrap = document.createElement('div');
    knownWrap.className = 'xlr-prf-known-wrap';
    knownWrap.append(knownClip);
    actions.querySelector('.js-social-proof')?.before(knownWrap);
    if (domId && follow) renderKnown(known, domId);

    // Blocking also drops the follow: the Follow pill hides while blocked and comes back on unblock.
    const block = makeToggle('xlr-prf-block', 'Block', 'Unblock', false, (active) =>
      users.act(username, active ? 'unblock' : 'block')
        .then((ok) => { if (ok) applyFollow({ following: false, blocking: !active }); return ok; }), blockSvg.cloneNode(true));
    block.btn.classList.add('xlr-loading');
    // active = retweets hidden (want_retweets false); clicking passes the desired want_retweets.
    const rts = makeToggle('xlr-prf-rts', 'Turn off Retweets', 'Turn on Retweets', false,
      (active) => users.act(username, active ? 'showRetweets' : 'hideRetweets'), retweetSvg.cloneNode(true));
    rts.btn.classList.add('xlr-loading');

    // Mute/Block/Retweets as icon toggles beside Follow, in the space right of the avatar.
    // Not on your own profile, where native "Edit profile" stays below.
    if (username.toLowerCase() !== selfName) {
      const row = document.createElement('div');
      row.className = 'xlr-prf-actions';
      row.append(mute.btn, block.btn, rts.btn, ...(follow ? [follow.btn] : []));
      header.appendChild(row);
    }

    fetchMembership(username).finally(() => {
      section.classList.remove('xlr-prf-loading');
      renderChips();
    });
    users.relationship(username, { fresh: true }).then((rel) => {
      mute.set(!!rel.muting);
      block.set(!!rel.blocking);
      rts.set(rel.want_retweets === false);
      applyFollow(rel);
      block.btn.classList.remove('xlr-loading');
      rts.btn.classList.remove('xlr-loading');
      follow && follow.btn.classList.remove('xlr-loading');
    });
  }

  // Hover card on @handles, avatars and names (x.com's hovercard, which TweetDeck never had): avatar,
  // name, bio, Following/Followers and your list chips. Opens after a short intent delay — the user
  // fetch starts during it — and instantly while another card is up, like tooltips. Stays open while
  // the pointer is on it (or its list picker is open) so the chips stay usable. Clicking still opens
  // TweetDeck's own profile popup.
  const hc = document.createElement('div');
  hc.className = 'xlr-hc';
  document.body.appendChild(hc);
  let hcLink = null, hcAnchor = null, hcCtx = null, hcShowT, hcPrefT, hcHideT;
  const fmtCount = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format;
  const hcHandle = (a) => a?.getAttribute('href')?.match(/^https?:\/\/(?:twitter|x)\.com\/(\w{1,15})\/?$/)?.[1];
  // FollowersYouKnow: the people you follow who follow this account (x.com's "Followed by …",
  // 500 calls / 15 min). No total comes back, so one 50-user page is the count, "+" when it's full.
  const hcKnown = {};
  const knownFollowers = (userId) => hcKnown[userId] ??= XApi.gql('FollowersYouKnow',
    { userId, count: 50, includePromotedContent: false }).then(r => r.json()).then((data) =>
      (data?.data?.user?.result?.timeline?.timeline?.instructions || []).flatMap(i => i.entries || [])
        .map(e => e.content?.itemContent?.user_results?.result).filter(Boolean)
        .map(r => ({ name: r.core?.name || r.legacy?.name, n: r.core?.screen_name || r.legacy?.screen_name, img: r.avatar?.image_url || r.legacy?.profile_image_url_https })),
    ).catch(() => { delete hcKnown[userId]; return []; });
  // "Followed by A, B and N others you follow", led by up to three of their avatars. Names open
  // the profile popup (rel="user"); "N others" unfolds the rest as linked avatar + name rows.
  const renderKnown = (known, userId) => knownFollowers(userId).then((followers) => {
    if (!followers.length) return;
    const n = followers.length - 2, more = followers.length >= 50 ? '+' : '';
    const userLink = (f) => Object.assign(document.createElement('a'), { href: `https://twitter.com/${f.n}`, rel: 'user', target: '_blank' });
    const b = (f) => { const a = userLink(f); a.append(Object.assign(document.createElement('b'), { textContent: f.name, dir: 'auto' })); return a; };
    const avatars = document.createElement('span');
    avatars.className = 'xlr-hc-known-avatars';
    avatars.append(...followers.slice(0, 3).map(k => Object.assign(document.createElement('img'), { src: k.img, alt: '' })));
    const text = document.createElement('span');
    text.append('Followed by ', b(followers[0]));
    if (followers.length === 2) text.append(' and ', b(followers[1]));
    known.append(avatars, text);
    if (n > 0) {
      const others = Object.assign(document.createElement('button'), { type: 'button', className: 'xlr-hc-known-more', textContent: `${n}${more} other${n === 1 && !more ? '' : 's'} you follow` });
      const all = Object.assign(document.createElement('div'), { className: 'xlr-hc-known-all', inert: true });
      all.append(...followers.slice(2).map((f) => {
        const a = userLink(f);
        a.append(Object.assign(document.createElement('img'), { src: f.img, alt: '' }), Object.assign(document.createElement('bdi'), { textContent: f.name }));
        return a;
      }));
      // Unfolds in a 0fr → 1fr grid track (xlr.css), so the centred popup glides instead of jumping.
      const unfold = Object.assign(document.createElement('div'), { className: 'xlr-hc-known-unfold' });
      const clip = document.createElement('div');
      clip.append(all);
      unfold.append(clip);
      others.onclick = () => {
        const open = unfold.classList.toggle('xlr-open');
        all.inert = !open;
        others.setAttribute('aria-expanded', open);
      };
      others.setAttribute('aria-expanded', 'false');
      text.append(', ', b(followers[1]), ' and ', others);
      known.append(unfold);
    }
  });
  const hcAvatar = (u) => u.profile_image_url_https.replace('_normal.', '_bigger.');
  const pinSvg = mkSvg('M12 7c-1.93 0-3.5 1.57-3.5 3.5S10.07 14 12 14s3.5-1.57 3.5-3.5S13.93 7 12 7zm0 5c-.827 0-1.5-.673-1.5-1.5S11.173 9 12 9s1.5.673 1.5 1.5S12.827 12 12 12zm0-10c-4.687 0-8.5 3.813-8.5 8.5 0 5.967 7.621 11.116 7.945 11.332l.555.37.555-.37c.324-.216 7.945-5.365 7.945-11.332C20.5 5.813 16.687 2 12 2zm0 17.77c-1.665-1.241-6.5-5.196-6.5-9.27C5.5 6.916 8.416 4 12 4s6.5 2.916 6.5 6.5c0 4.073-4.835 8.028-6.5 9.27z');
  const verifiedSvg = mkSvg('M22.25 12c0-1.43-.88-2.67-2.19-3.34.46-1.39.2-2.9-.81-3.91s-2.52-1.27-3.91-.81c-.66-1.31-1.91-2.19-3.34-2.19s-2.67.88-3.33 2.19c-1.4-.46-2.91-.2-3.92.81s-1.26 2.52-.8 3.91c-1.31.67-2.2 1.91-2.2 3.34s.89 2.67 2.2 3.34c-.46 1.39-.21 2.9.8 3.91s2.52 1.26 3.91.81c.67 1.31 1.91 2.19 3.34 2.19s2.68-.88 3.34-2.19c1.39.45 2.9.2 3.91-.81s1.27-2.52.81-3.91c1.31-.67 2.19-1.91 2.19-3.34zm-11.71 4.2L6.8 12.46l1.41-1.42 2.26 2.26 4.8-5.23 1.47 1.36-6.2 6.77z');

  // The bio as links: t.co URLs as their expanded link, @mentions as rel="user", #hashtags as
  // rel="hashtag" — the markup TweetDeck's own tweet text uses.
  const BIO_TOKEN_RE = /(https:\/\/t\.co\/\w+)|(^|[^\w@\/])@(\w{1,15})|(^|[^\p{L}\p{N}_&\/])#([\p{L}\p{N}_]*\p{L}[\p{L}\p{N}_]*)/gu;
  function linkifyHcBio(u) {
    const text = u.description || '', frag = document.createDocumentFragment();
    const urls = Object.fromEntries((u.entities?.description?.urls || []).map(e => [e.url, e]));
    const mk = (href, label, rel) => Object.assign(document.createElement('a'), { href, textContent: label, target: '_blank', ...(rel && { rel }) });
    let last = 0;
    for (const m of text.matchAll(BIO_TOKEN_RE)) {
      const [whole, url, preAt, handle, preHash, tag] = m;
      const lead = preAt ?? preHash ?? '';
      frag.append(text.slice(last, m.index) + lead);
      if (url) frag.append(urls[url] ? mk(urls[url].expanded_url, urls[url].display_url) : url);
      else if (handle) frag.append(mk(`https://twitter.com/${handle}`, '@' + handle, 'user'));
      else frag.append(mk(`https://twitter.com/search?q=%23${encodeURIComponent(tag)}`, '#' + tag, 'hashtag'));
      last = m.index + whole.length;
    }
    frag.append(text.slice(last));
    return frag;
  }

  // Follow pill and Mute icon toggle, for the hover card and the user view. Following an account
  // re-reads the relationship so a protected one lands on "Requested"; Follow hides while blocked.
  // Mute is the profile popup's icon toggle: grey at rest, amber while muted.
  function followMute(username) {
    const follow = makeToggle('xlr-hc-follow', 'Follow', 'Following', false, async (active) => {
      if (active) return users.act(username, 'unfollow');
      if (!(await users.act(username, 'follow'))) return false;
      const rel = await users.relationship(username);
      applyRel(rel.following || rel.following_requested ? rel : { following: true });
      return false;   // applyRel already set the state
    });
    const applyRel = (rel) => {
      const requested = !!rel.following_requested && !rel.following;
      follow.set(!!rel.following || requested);
      follow.btn.classList.toggle('xlr-requested', requested);
      if (requested) follow.btn.textContent = 'Requested';
      follow.btn.hidden = !!rel.blocking;
    };
    follow.btn.classList.add('xlr-loading');
    const mute = makeToggle('xlr-hc-mute', 'Mute', 'Unmute', isMuted(username),
      (active) => active ? unmuteUser(username) : muteUser(username, { delist: false }), muteSvg.cloneNode(true));
    const rel = users.relationship(username).then((r) => {
      applyRel(r);
      mute.set(!!r.muting);
      follow.btn.classList.remove('xlr-loading');
      return r;
    });
    return { follow, mute, rel };
  }

  // link is what was hovered; ctx the in-column handle the card first opened from (the same link,
  // unless a bio mention swapped the card), where its clicks are replayed.
  function showHc(link, anchor, u, instant, ctx) {
    const username = u.screen_name;
    hc.innerHTML = `<div class="xlr-hc-top"><a class="xlr-hc-head" rel="user" target="_blank"><img class="xlr-hc-avatar" alt="">
      <span class="xlr-hc-names"><b class="xlr-hc-name"></b><span class="xlr-hc-sub"><span class="xlr-hc-handle"></span>
      <span class="xlr-hc-fy" hidden>Follows you</span></span></span></a></div>
      <p class="xlr-hc-bio"></p><div class="xlr-hc-loc"></div>
      <div class="xlr-hc-stats"><span><b></b> Following</span><span><b></b> Followers</span></div>
      <div class="xlr-hc-known"></div>`;
    hc.querySelector('.xlr-hc-head').href = `https://twitter.com/${username}`;
    hc.querySelector('.xlr-hc-avatar').src = hcAvatar(u);
    hc.querySelector('.xlr-hc-name').textContent = u.name;
    if (u.verified) hc.querySelector('.xlr-hc-name').appendChild(verifiedSvg.cloneNode(true));
    hc.querySelector('.xlr-hc-handle').textContent = '@' + username;
    const bio = hc.querySelector('.xlr-hc-bio');
    bio.append(linkifyHcBio(u));
    if (u.location) hc.querySelector('.xlr-hc-loc').append(pinSvg.cloneNode(true), u.location);
    const [following, followers] = hc.querySelectorAll('.xlr-hc-stats b');
    following.textContent = fmtCount(u.friends_count);
    followers.textContent = fmtCount(u.followers_count);

    if (u.id_str !== users.me()) renderKnown(hc.querySelector('.xlr-hc-known'), u.id_str);

    // Not shown on your own card.
    if (u.id_str !== users.me()) {
      const { follow, mute, rel } = followMute(username);
      hc.querySelector('.xlr-hc-top').append(mute.btn, follow.btn);
      const fy = hc.querySelector('.xlr-hc-fy');
      rel.then((r) => { fy.hidden = !r.followed_by; });
    }

    if (listStore.catalog()) {
      const row = document.createElement('div');
      row.className = memberOf(username) ? 'xlr-hc-lists' : 'xlr-hc-lists xlr-hc-loading';
      const chips = document.createElement('div');
      chips.className = 'xlr-prf-chips';
      const addBtn = mkBtn('xlr-hc-add', 'Add to list', plusSvg);
      addBtn.append(document.createElement('span'));   // "Add to list" label, shown only with no chips
      // showHc rebuilds the card on every open; within one card chips are kept by list id, so
      // only an added chip scales in (xlr-hc-chip-new) and a removed one fades out first.
      let first = true;
      const renderChips = () => {
        const ids = memberOf(username) || new Set();
        for (const chip of chips.children) {
          if (ids.has(chip.dataset.listId) || chip.classList.contains('xlr-hc-chip-leaving')) continue;
          chip.classList.add('xlr-hc-chip-leaving');
          setTimeout(() => chip.remove(), 180);
        }
        for (const id of ids) {
          if (chips.querySelector(`[data-list-id="${id}"]:not(.xlr-hc-chip-leaving)`)) continue;
          const chip = makeChip(id, username);
          chip.dataset.listId = id;
          if (!first) chip.classList.add('xlr-hc-chip-new');
          chips.appendChild(chip);
        }
        first = false;
      };
      renderChips();
      watchChips(username, row, renderChips);
      addBtn.onmousedown = () => { addBtn._wasOpen = popover.matches(':popover-open'); };
      addBtn.onclick = (e) => {
        e.preventDefault(); e.stopPropagation();
        if (!addBtn._wasOpen) showPopover(addBtn, username);
      };
      row.append(chips, addBtn);
      hc.appendChild(row);
      fetchMembership(username).finally(() => {
        if (!row.isConnected) return;
        row.classList.remove('xlr-hc-loading');
        renderChips();
      });
    }

    // Below the hovered element, flipped above when it won't fit. Anchored by `bottom` when above so
    // chips loading in grow the card away from the handle instead of over it.
    hcLink = link; hcAnchor = anchor; hcCtx = ctx;
    // TweetDeck only opens its profile popup / search column for links inside a column, so the
    // name, a bio @mention or #hashtag clicks a hidden copy of itself next to that in-column handle.
    hc.onclick = (e) => {
      const a = e.target.closest('a[rel]');
      if (!a || !ctx.isConnected) return;
      e.preventDefault();
      hideHc();
      const proxy = a.cloneNode(true);
      proxy.hidden = true;
      ctx.after(proxy);
      proxy.click();
      proxy.remove();
    };
    hc.classList.toggle('xlr-hc-instant', instant);
    const r = anchor.getBoundingClientRect(), w = hc.offsetWidth, h = hc.offsetHeight;
    const up = r.bottom + 8 + h > innerHeight && r.top - 8 - h >= 0;
    const left = Math.max(8, Math.min(r.left, innerWidth - w - 8));
    Object.assign(hc.style, {
      left: left + 'px',
      top: up ? 'auto' : r.bottom + 8 + 'px',
      bottom: up ? innerHeight - r.top + 8 + 'px' : 'auto',
      transformOrigin: `${Math.min(r.left + r.width / 2, left + w) - left}px ${up ? '100%' : '0'}`,
    });
    hc.classList.add('xlr-hc-open');
  }

  const hcMenuOpen = () => popover.matches(':popover-open') && hc.contains(popoverAnchor);
  const hideHc = () => {
    clearTimeout(hcShowT); clearTimeout(hcPrefT); clearTimeout(hcHideT);
    // The card's list menu belongs to it: it closes with the card rather than outliving it.
    if (hcMenuOpen()) popover.hidePopover();
    hcLink = null;
    hc.classList.remove('xlr-hc-open', 'xlr-hc-instant');
  };

  document.addEventListener('mouseover', (e) => {
    // A bio @mention in the card swaps the card to that account in place, after the same intent delay.
    const inCard = hc.contains(e.target);
    if (inCard || popover.contains(e.target)) clearTimeout(hcHideT);
    // While its list menu is open the card stays on its user: no swapping to a handle passed on the way.
    if (hcMenuOpen()) return;
    const link = e.target.closest?.(inCard ? '.xlr-hc-bio a[rel="user"]' : 'a[rel="user"]');
    const name = hcHandle(link);
    if (!name) return;
    clearTimeout(hcHideT);
    if (link === hcLink) return;
    clearTimeout(hcShowT); clearTimeout(hcPrefT);
    const anchor = inCard ? hcAnchor : e.target.closest('img') || link;
    const ctx = inCard ? hcCtx : link;
    const open = hc.classList.contains('xlr-hc-open'), delay = open && !inCard ? 0 : 350;
    const user = users.byHandle(name);
    user?.then((u) => { if (u) new Image().src = hcAvatar(u); }, () => {});   // avatar loads during the delay
    // Follow state and "Followed by" (which needs the user's id) take ~300ms on top of the user's
    // ~250ms, so they start once the hover has lasted 200ms, and the card waits up to 250ms past its
    // delay for them: it opens whole instead of growing a beat later. Slower ones fade in once open.
    const extras = (u) => Promise.all([users.relationship(name), u.id_str !== users.me() && knownFollowers(u.id_str)]);
    hcPrefT = setTimeout(() => user?.then((u) => u && extras(u), () => {}), delay ? 200 : 0);
    hcShowT = setTimeout(async () => {
      const u = await user?.catch(() => null);
      if (!u) return;
      await Promise.race([extras(u), new Promise((r) => setTimeout(r, 250))]);
      if (link.matches(':hover')) showHc(link, anchor, u, open, ctx);
    }, delay);
  });
  document.addEventListener('mouseout', (e) => {
    const to = e.relatedTarget;
    // Leaving a bio mention for elsewhere in the card cancels its pending swap.
    if (e.target.closest?.('.xlr-hc-bio a[rel="user"]')?.contains(to) === false) { clearTimeout(hcShowT); clearTimeout(hcPrefT); }
    if (to && (hc.contains(to) || popover.contains(to) || (!hcMenuOpen() && hcHandle(to.closest?.('a[rel="user"]'))))) return;
    clearTimeout(hcShowT); clearTimeout(hcPrefT);
    clearTimeout(hcHideT);
    hcHideT = setTimeout(hideHc, 150);
  });
  // Clicking a handle opens TweetDeck's profile popup; scrolling detaches the card from its handle.
  document.addEventListener('mousedown', (e) => { if (e.target.closest?.('a[rel="user"]') && !hc.contains(e.target)) hideHc(); }, true);
  document.addEventListener('scroll', (e) => { if (e.target !== popover) hideHc(); }, true);
  popover.addEventListener('toggle', (e) => {
    if (e.newState === 'closed' && hc.contains(popoverAnchor) && !hc.matches(':hover')) hideHc();
  });

  // The X user API returns only URL entities for a bio — never @mention entities — so
  // TweetDeck renders bio mentions as plain text. Linkify them into rel="user" anchors
  // (the markup profile_summary uses for the @handle), which TweetDeck's global click
  // handler turns into a fresh profile popup. Walk text nodes so existing URL links —
  // and any mention we've already wrapped — stay untouched; the @ must follow a boundary
  // so emails (me@host) and paths (/@handle) don't match.
  const MENTION_RE = /(^|[^\w@\/])@(\w{1,15})/g;
  function linkifyBio(bio) {
    if (seen.has(bio)) return;
    seen.add(bio);
    const nodes = [];
    const walker = document.createTreeWalker(bio, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (!walker.currentNode.parentElement.closest('a')) nodes.push(walker.currentNode);
    }
    for (const node of nodes) {
      const text = node.textContent;
      MENTION_RE.lastIndex = 0;
      if (!MENTION_RE.test(text)) continue;
      MENTION_RE.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0, m;
      while ((m = MENTION_RE.exec(text))) {
        frag.append(text.slice(last, m.index) + m[1]);
        const a = document.createElement('a');
        a.href = `https://twitter.com/${m[2]}`;
        a.rel = 'user';
        a.className = 'pretty-link';
        a.target = '_blank';
        a.textContent = '@' + m[2];
        frag.append(a);
        last = m.index + m[0].length;
      }
      frag.append(text.slice(last));
      node.replaceWith(frag);
    }
  }

  // Repurpose a search column's native search type-icon into a one-click "reset engagement
  // filters" control: clicking it snaps the column to the primary list column's engagement mins,
  // clearing any bump override so the column rejoins the mirror. Mention columns (searching a
  // @handle) are the exception — they reset to just the baseline min_faves:2, no retweet/reply
  // floor, since mentions are rare enough that any floor over-filters them. Keyed on a class
  // (not a `seen` set) so re-rendered headers get re-wired; stopPropagation suppresses the
  // header's own reset action.
  // What the reset control snaps a query to. Mention columns drop every engagement floor, keeping
  // only the baseline min_faves after the @handle; everything else takes the primary column's mins.
  const resetTarget = (value) => {
    if (AT_RE.test(value)) {
      const rest = value.replace(/\bmin_(?:faves|retweets|replies):\d+\s*/gi, '').trim();
      return rest ? `${rest} min_faves:${BASE_ENG.fav}` : `min_faves:${BASE_ENG.fav}`;
    }
    return applyEngagement(value, primaryEng());
  };

  // The reset control is the column's own type icon, so it only reads as clickable while a reset
  // would change something: `xlr-dirty` (blue + pointer, xlr.css) whenever the query's mins differ
  // from its reset target. Re-checked after every programmatic filter change and on typing.
  function syncResetIcons() {
    const same = (a, b) => a.fav === b.fav && a.rt === b.rt && a.reply === b.reply;
    for (const icon of document.querySelectorAll('.column-type-icon.xlr-reset-search')) {
      const input = icon.closest('.js-column-header')?.querySelector(EDIT_BOX);
      icon.classList.toggle('xlr-dirty', !!input && !same(engOf(input.value), engOf(resetTarget(input.value))));
    }
  }
  document.addEventListener('input', (e) => { if (e.target.matches?.(EDIT_BOX)) syncResetIcons(); });

  // Click tally for the custom action-bar buttons (localStorage.xlrActionClicks, keyed user-search /
  // filter / add / remove / mute). process() lays the bar out most-clicked first from the counts as of
  // page load, so buttons never reshuffle mid-session. Read it with xlrActionClicks() in the console.
  // Capture phase, since the buttons stop propagation.
  const clickKey = (btn) => btn?.className.match(/\bxlr-([a-z-]+)-btn\b/)?.[1];
  let loadClicks = {};
  try { loadClicks = JSON.parse(localStorage.xlrActionClicks).counts || {}; } catch {}
  const byClicks = (a, b) => (loadClicks[clickKey(b)] || 0) - (loadClicks[clickKey(a)] || 0);
  document.addEventListener('click', (e) => {
    const btn = e.target.closest?.('ul.tweet-actions button[class*="xlr-"], ul.tweet-detail-actions button[class*="xlr-"]');
    const key = clickKey(btn);
    if (!key) return;
    const tally = JSON.parse(localStorage.xlrActionClicks || 'null') || { since: new Date().toISOString().slice(0, 10), counts: {} };
    tally.counts[key] = (tally.counts[key] || 0) + 1;
    localStorage.xlrActionClicks = JSON.stringify(tally);
  }, true);
  window.xlrActionClicks = () => {
    const { since, counts } = JSON.parse(localStorage.xlrActionClicks || 'null') || { counts: {} };
    return { since, ...Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1])) };
  };

  function processColumnHeader(header) {
    const section = header.closest('section.column');
    const isSearch = header.querySelector('.column-type-icon.icon-search');

    const icon = header.querySelector('.column-type-icon.icon-search:not(.xlr-reset-search)');
    if (icon) {
      icon.classList.add('xlr-reset-search');
      icon.title = 'Reset engagement filters to the primary column';
      icon.onclick = (e) => {
        e.preventDefault(); e.stopPropagation();
        const input = header.querySelector(EDIT_BOX);
        if (input) setFilterInput(input, resetTarget(input.value));
      };
    }
    syncResetIcons();

    // Engagement step controls sat just before the column's settings icon: bump (↑) raises the
    // cheapest threshold past this column's top tweet; cut (↓) halves the threshold that sheds the
    // most engagement (see bumpColumn / cutColumn), and a trash button removes the column outright —
    // search columns hide the native settings gear (xlr.css), so this is their only one-click remove.
    const settingsLink = header.querySelector('.column-settings-link');
    if (isSearch && settingsLink && !header.querySelector('.xlr-bump-btn')) {
      const bump = mkBtn('xlr-hdr-step xlr-bump-btn', 'Bump past top tweet', bumpSvg);
      bump.onclick = (e) => { e.preventDefault(); e.stopPropagation(); bumpColumn(section); };
      const cut = mkBtn('xlr-hdr-step xlr-cut-btn', 'Cut engagement mins by half', cutSvg);
      cut.onclick = (e) => { e.preventDefault(); e.stopPropagation(); cutColumn(section); };
      const del = mkBtn('xlr-hdr-step xlr-del-btn', 'Delete column', trashSvg);
      del.onclick = (e) => {
        e.preventDefault(); e.stopPropagation();
        try { TD.controller.columnManager.deleteColumn(section.getAttribute('data-column')); } catch {}
      };
      settingsLink.parentNode.insertBefore(bump, settingsLink);
      settingsLink.parentNode.insertBefore(cut, settingsLink);
      settingsLink.parentNode.insertBefore(del, settingsLink);
    }
  }

  // The column's current top (most recent visible) tweet as a TweetDeck chirp entity, exposing
  // exact likeCount / retweetCount / replyCount — read straight from the column's model.
  function topChirp(col) {
    const art = [...col.querySelectorAll('article.stream-item')]
      .find(a => a.offsetParent !== null && a.style.display !== 'none');
    const key = art?.getAttribute('data-key');
    if (!key) return null;
    try { return TD.controller.columnManager.get(col.getAttribute('data-column'))?.updateIndex?.[key] || null; }
    catch { return null; }
  }

  const listSearchCols = () => [...document.querySelectorAll('section.column')]
    .filter(c => c.querySelector('.column-type-icon.icon-search'))
    .filter(c => { const i = c.querySelector(EDIT_BOX); return i && /\blist:/i.test(i.value); });

  // The engagement mins the reset control snaps a column to: the primary list column's own
  // thresholds — the leftmost list: column, the same one the mirror broadcasts from. Falls back to
  // the baseline when no list column is open.
  const primaryEng = () => {
    const primary = listSearchCols()[0]?.querySelector(EDIT_BOX);
    return primary ? engOf(primary.value) : { ...BASE_ENG };
  };

  // How close (as a fraction of the winner's cost) the runner-up axis must be for bump/cut to treat
  // the pick as a near-arbitrary tie. Lower = only the closest calls trigger a recalibration.
  const TIE_TOL = 0.15;

  // The reference column whose live tweets define the engagement ratio: the "primary list". Its own
  // like-for-retweet / like-for-reply rate is the single source of truth for the bump weights, so
  // every near-tie calibrates from here — not from whichever column happened to be clicked. The
  // list: id is set in Settings (injectWeights); this is only the fallback until one is saved. Clear
  // the field (stored '') to switch calibration off and keep the manual weights.
  const DEFAULT_PRIMARY_LIST = '815723390048866304';
  const primaryList = () => (localStorage.xlrPrimaryList ?? DEFAULT_PRIMARY_LIST).trim();

  // Re-derive the retweet / reply weights from the primary list's currently-loaded tweets: the
  // stream's own like-for-retweet and like-for-reply exchange rate (Σlikes / Σretweets,
  // Σlikes / Σreplies) — what a fave-equivalent weight is meant to be, measured instead of guessed.
  // Returns null when no list is set, its column isn't open, or the sample is too thin to trust.
  function calibrateWeights() {
    const id = primaryList();
    if (!id) return null;
    const col = [...document.querySelectorAll('section.column')]
      .find(c => c.querySelector(EDIT_BOX)?.value?.includes('list:' + id));
    let idx;
    try { idx = TD.controller.columnManager.get(col?.getAttribute('data-column'))?.updateIndex; }
    catch { return null; }
    if (!idx) return null;
    let n = 0, fav = 0, rt = 0, reply = 0;
    for (const c of Object.values(idx)) {
      if (!c || typeof c.likeCount !== 'number') continue;
      n++; fav += c.likeCount || 0; rt += c.retweetCount || 0; reply += c.replyCount || 0;
    }
    if (n < 8 || !fav || !rt || !reply) return null;
    return { rt: Math.max(1, Math.round(fav / rt)), reply: Math.max(1, Math.round(fav / reply)) };
  }

  // Pick the winning option and, on a near-arbitrary tie, let real engagement data break it. Each
  // opt carries a fave-equivalent `cost` (step × weight); `dir` is 'min' for a bump (cheapest wins)
  // or 'max' for a cut (biggest shed wins). When two-plus options land within TIE_TOL of the winner
  // the default weights can't really separate them, so re-derive weights from the primary list
  // (calibrateWeights), save them as the bump weights (Settings + every future pick then follow the
  // real ratio), re-price, and toast. Falls back to a plain near-tie toast when the sample is thin.
  function resolveTie(opts, dir) {
    const pick = () => opts.reduce((a, b) => ((dir === 'min' ? b.cost < a.cost : b.cost > a.cost) ? b : a));
    let best = pick();
    const close = opts.filter(o => dir === 'min'
      ? o.cost <= best.cost * (1 + TIE_TOL) : o.cost >= best.cost * (1 - TIE_TOL));
    if (close.length < 2) return best;
    const cal = calibrateWeights();
    if (cal) {
      for (const o of opts) o.cost = o.step * (o.key === 'fav' ? 1 : cal[o.key]);
      best = pick();
      localStorage.setItem('xlrEngWeights', JSON.stringify(cal));
      window.showToast?.(`Calibrated from primary list — 1 RT ≈ ${cal.rt}, 1 reply ≈ ${cal.reply} likes; saved & ${dir === 'min' ? 'bumped' : 'cut'} ${best.label}`, { type: 'success' });
    } else {
      const sign = dir === 'min' ? '+' : '−';
      const list = close.map(o => `${sign}${o.step} ${o.label} (≈${Math.round(o.cost)})`).join(' or ');
      window.showToast?.(`Near-tie — ${list} — applied ${best.label}`, { type: 'info' });
    }
    return best;
  }

  // Raise the single cheapest threshold that drops this column's top tweet. Each axis's next
  // ladder rung above the tweet's count would exclude it; its fave-equivalent price is
  // (rung − current) × weight (faves weight 1). Pick the smallest — so a 40-fave / 0-RT tweet
  // bumps to min_retweets:1 (≈20) rather than min_faves:45. Just rewrites the query; on a list
  // follower the change sticks until the primary next changes (see syncListColumns).
  function bumpColumn(col) {
    const input = col?.querySelector(EDIT_BOX);
    const chirp = input && topChirp(col);
    if (!chirp) return;
    const w = engWeights(), cur = engOf(input.value);
    const axes = [
      { key: 'fav', label: 'likes', count: chirp.likeCount || 0, weight: 1 },
      { key: 'rt', label: 'retweets', count: chirp.retweetCount || 0, weight: w.rt },
      { key: 'reply', label: 'replies', count: chirp.replyCount || 0, weight: w.reply },
    ];
    // Price each axis's bump in fave-equivalents (step × weight); keep only the ones that would
    // actually move the threshold. resolveTie picks the cheapest and calibrates on a near-tie.
    const opts = [];
    for (const a of axes) {
      const target = nextStep(a.count), step = target - cur[a.key];
      if (step * a.weight > 0) opts.push({ key: a.key, label: a.label, target, step, cost: step * a.weight });
    }
    if (!opts.length) return;
    const best = resolveTie(opts, 'min');
    setFilterDebounced(input, applyEngagementClean(input.value, { ...cur, [best.key]: best.target }));
  }

  const BASE_ENG = { fav: 2, rt: 0, reply: 0 };

  // Loosen this column: halve the single threshold whose halving removes the most fave-equivalents
  // (e.g. min_replies:6 → 3 sheds 3×240 = 720, beating min_faves:1000 → 500's 500), rounding the
  // result down to a ladder rung. Floors at the reset baseline (faves 2, rt/replies 0). Just
  // rewrites the query; on a list follower the change sticks until the primary next changes.
  function cutColumn(col) {
    const input = col?.querySelector(EDIT_BOX);
    if (!input) return;
    const cur = engOf(input.value), w = engWeights();
    const axes = [
      { key: 'fav', label: 'likes', weight: 1 },
      { key: 'rt', label: 'retweets', weight: w.rt },
      { key: 'reply', label: 'replies', weight: w.reply },
    ];
    // Each axis above baseline can be halved (rounded down to a rung, floored at baseline); its cut
    // is worth the fave-equivalents shed (step × weight). resolveTie picks the biggest shed and
    // calibrates on a near-tie.
    const opts = [];
    for (const a of axes) {
      const c = cur[a.key], f = BASE_ENG[a.key];
      if (c <= f) continue;
      let t = prevRung(c / 2);
      if (t == null || t >= c) t = f;
      t = Math.max(f, t);
      if (t >= c) continue;
      opts.push({ key: a.key, label: a.label, target: t, step: c - t, cost: (c - t) * a.weight });
    }
    if (!opts.length) return;
    const best = resolveTie(opts, 'max');
    setFilterDebounced(input, applyEngagementClean(input.value, { ...cur, [best.key]: best.target }));
  }

  // The list: search columns follow the leftmost one (the "primary") like a listener: whenever the
  // primary's engagement thresholds change, broadcast them to every other list: column. Between
  // primary changes the followers are free — a hand-typed edit, bump, or cut on a follower sticks
  // until the primary next changes. First sight counts as a change, so columns line up on load.
  // Keyword/@mention columns (no list:) are untouched.
  let lastPrimaryEng = null;
  function syncListColumns() {
    const cols = listSearchCols();
    if (cols.length < 2) { lastPrimaryEng = null; return; }
    const [primary, ...followers] = cols;
    const primaryInput = primary.querySelector(EDIT_BOX);
    if (document.activeElement === primaryInput) return; // mid-edit — value not committed yet
    const P = engOf(primaryInput.value);
    if (!P.fav) return; // no baseline min_faves on the primary — nothing authoritative to mirror
    const key = `${P.fav}/${P.rt}/${P.reply}`;
    if (key === lastPrimaryEng) return; // primary unchanged — leave followers to their own edits
    lastPrimaryEng = key;
    for (const col of followers) {
      const input = col.querySelector(EDIT_BOX);
      if (document.activeElement === input) continue; // don't clobber an active edit
      const cur = engOf(input.value);
      if (cur.fav !== P.fav || cur.rt !== P.rt || cur.reply !== P.reply)
        setFilterDebounced(input, applyEngagement(input.value, P), BROADCAST_DELAY);
    }
  }

  // Surface the bump weights (a retweet / reply's like-equivalent) in the Settings modal, next to
  // OldTweetDeck's Import/Export/Restore buttons. Persisted to localStorage; read by engWeights.
  function injectWeights(container) {
    if (!container || container.querySelector('.xlr-eng-weights')) return;
    const w = engWeights();
    const box = document.createElement('div');
    box.className = 'xlr-eng-weights';
    box.innerHTML = `<div class="xlr-eng-title">Bump weights</div>
      <label>A retweet is worth <input type="number" min="0" step="1" data-k="rt" value="${w.rt}"> likes</label>
      <label>A reply is worth <input type="number" min="0" step="1" data-k="reply" value="${w.reply}"> likes</label>
      <label>Calibrate from list id <input type="text" inputmode="numeric" data-primary-list value="${primaryList()}"></label>`;
    box.addEventListener('input', (e) => {
      if (e.target.matches('[data-primary-list]')) {
        localStorage.setItem('xlrPrimaryList', e.target.value.replace(/\D/g, ''));
        return;
      }
      const k = e.target.dataset.k; if (!k) return;
      const cur = engWeights();
      cur[k] = Math.max(0, parseInt(e.target.value, 10) || 0);
      localStorage.setItem('xlrEngWeights', JSON.stringify(cur));
    });
    container.appendChild(box);
  }

  function updateButtonStates() {
    let atUser = null;
    for (const col of document.querySelectorAll('.column-panel')) {
      const val = col.querySelector(EDIT_BOX)?.value;
      if (!val) continue;
      if (atUser == null) atUser = val.trim().match(AT_RE)?.[1].toLowerCase() ?? null;
      const fromUser = val.match(FROM_RE)?.[1].toLowerCase() ?? null;
      for (const btn of col.querySelectorAll('.xlr-filter-btn')) {
        btn.classList.toggle('xlr-active', btn.dataset.xlrUsername === fromUser);
      }
    }
    for (const btn of document.querySelectorAll('.xlr-user-search-btn')) {
      btn.classList.toggle('xlr-active', btn.dataset.xlrUsername === atUser);
    }
  }

  // X strips a quoted tweet from search/list results when the viewer has muted its author,
  // so TweetDeck falls back to "This Tweet is unavailable". The tweet is still fetchable by
  // id, so re-fetch it, rebuild the quoted card through TweetDeck's own pipeline, and drop
  // in a subtle muted marker — rather than leaving the whole quote hidden.
  // Fetch a single tweet by id; the raw result is cached (incl. nulls) so repeated column
  // refreshes don't re-hit the API for the same quote. Each render adapts it afresh through
  // interception's parseTweet: fromJSONObject converts entity indices to UTF-16 in place, so
  // a legacy tweet must never be fed to it twice.
  const quoteCache = {};
  const fetchQuotedResult = (id) => (quoteCache[id] ??= (async () => {
    try {
      const j = await (await XApi.gql('TweetResultByRestId', { tweetId: id, withCommunity: false, includePromotedContent: false, withVoice: false })).json();
      let r = j?.data?.tweetResult?.result;
      if (r?.tweet) r = r.tweet;
      return r?.legacy ? r : null;
    } catch { return null; }
  })());

  const chirpFor = (article) => {
    try {
      const colId = article.closest('section.column')?.getAttribute('data-column');
      return colId ? TD.controller.columnManager.get(colId)?.findChirp(article.getAttribute('data-tweet-id')) : null;
    } catch { return null; }
  };

  async function recoverMutedQuote(article) {
    if (article.dataset.xlrQuoteDone || !article.querySelector('.quoted-tweet-unavailable')) return;
    article.dataset.xlrQuoteDone = '1';
    const chirp = chirpFor(article);
    const qid = chirp?.quotedStatusId;
    if (!qid) return;
    const result = await fetchQuotedResult(qid);
    const legacy = result && OTD.parseTweet(result);
    // Only un-hide when X says the author is muted — leave deleted/blocked quotes as-is.
    if (!legacy?.user?.muting) return;
    const placeholder = article.querySelector('.quoted-tweet-unavailable');
    if (!placeholder) return;
    try {
      const ts = new TD.services.TwitterStatus(chirp.account).fromJSONObject(legacy);
      chirp.setQuotedStatus(ts);
      const wrap = document.createElement('div');
      wrap.innerHTML = ts.renderQuotedTweet({ mediaPreviewSize: TD.vo.Column.MEDIA_PREVIEW_SIZE_MEDIUM });
      const node = wrap.firstElementChild;
      if (!node) return;
      node.classList.add('xlr-muted-quote');
      const anchor = node.querySelector('.username') || node.querySelector('.account-inline');
      if (anchor) anchor.insertAdjacentHTML('afterend', '<span class="xlr-muted-tag" title="You muted this account">muted</span>');
      placeholder.replaceWith(node);
    } catch {}
  }

  // Community notes: interception.js indexes birdwatch pivots by tweet id in
  // OTD.birdwatch (the legacy chirp shape can't carry them through
  // fromJSONObject). Decorate rendered tweets from that map — a note under the
  // tweet body / detail view, and a short-titled one inside quote boxes.
  const noteSvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3h14c1.1 0 2 .9 2 2v14c0 1.1-.9 2-2 2H5c-1.1 0-2-.9-2-2V5c0-1.1.9-2 2-2zm2 5.2h10V10H7V8.2zm0 3.5h10v1.8H7v-1.8zm0 3.5h6.5V17H7v-1.8z"/></svg>';
  const escNote = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  // Entity indices are code points into subtitle.text; each ref is a t.co link
  // whose display text is the covered substring.
  const noteTextHtml = (pivot) => {
    const cp = Array.from(pivot.subtitle?.text ?? '');
    const ents = (pivot.subtitle?.entities ?? []).filter((e) => e.ref?.url).sort((a, b) => a.fromIndex - b.fromIndex);
    let html = '', pos = 0;
    for (const e of ents) {
      if (e.fromIndex < pos || e.toIndex > cp.length) continue;
      html += escNote(cp.slice(pos, e.fromIndex).join(''));
      // Note text is contributor-authored, so only link http(s) — a javascript:/data: ref
      // renders as plain text instead of an anchor.
      let label = escNote(cp.slice(e.fromIndex, e.toIndex).join(''));
      html += /^https?:\/\//i.test(e.ref.url)
        ? `<a href="${escNote(e.ref.url)}" target="_blank" rel="noopener noreferrer">${label}</a>`
        : label;
      pos = e.toIndex;
    }
    return (html + escNote(cp.slice(pos).join(''))).replace(/\n/g, '<br>');
  };
  const noteBox = (pivot, inQuote) => {
    const box = document.createElement('div');
    box.className = 'xlr-note';
    const title = (inQuote && pivot.shorttitle) || pivot.title || 'Readers added context';
    box.innerHTML = `<div class="xlr-note-header">${noteSvg}<span>${escNote(title)}</span></div><div class="xlr-note-text">${noteTextHtml(pivot)}</div>`;
    // The tweet/quote around the box is actionable — keep note link clicks from
    // also opening the detail view.
    box.addEventListener('click', (e) => {
      if (e.target.closest('a')) e.stopPropagation();
    });
    return box;
  };
  function injectNotes(article) {
    const map = OTD.birdwatch;
    // Stream and detail articles both carry the main tweet's id (for RTs, the
    // retweeted status) in data-tweet-id.
    if (!article.dataset.xlrNotes) {
      article.dataset.xlrNotes = '1';
      const pivot = map[article.getAttribute('data-tweet-id')];
      const body = pivot && article.querySelector('.tweet-detail, .tweet-body');
      if (body) {
        // detail: above the timestamp row; stream: above the action footer
        const before = body.querySelector(':scope > .margin-tl, :scope > footer, :scope > .tweet-footer');
        body.insertBefore(noteBox(pivot, false), before);
      }
    }
    // Quote boxes render (sometimes late, via _showQuotedTweet) with their own id.
    for (const q of article.querySelectorAll('.quoted-tweet[data-tweet-id]')) {
      if (q.dataset.xlrNotes) continue;
      q.dataset.xlrNotes = '1';
      const pivot = map[q.getAttribute('data-tweet-id')];
      if (pivot) (q.firstElementChild ?? q).appendChild(noteBox(pivot, true));
    }
  }

  // Media lightbox: choose the card layout by observing whether the caption fits under the
  // media. The default (stacked) layout drops the caption below the media, flex-shrinking it
  // against the card's max-height; if that leaves the caption scrolling, promote to the
  // side-by-side rail (.otd-media-wide) so the tweet uses the horizontal space instead.
  // Reading the real overflow keeps every size cap in the CSS rather than mirrored here.
  // Decided once per modal, once the media has a height (that's what squeezes the caption).
  const processMediaModal = () => {
    const panel = document.querySelector('.med-fullpanel');
    if (!panel) return;
    // A large photo has no size for ~0.6s and then paints in progressively. Until it has loaded,
    // size it from the column's already-cached thumbnail (same aspect; xlr.css sizes
    // [data-xlr-ph="loading"]) and show that thumbnail under it, instead of a caption-only card
    // that jumps open. Per photo, so gallery navigation gets it too.
    const img = panel.querySelector('.med-tray img:not([data-xlr-ph])');
    if (img) {
      img.dataset.xlrPh = '';
      const id = img.src.match(/\/media\/([\w-]+)/)?.[1];
      const thumb = id && !img.complete && document.querySelector(`.js-media-image-link[style*="${id}"]`);
      const url = thumb?.style.backgroundImage.slice(5, -2);
      if (url) {
        const t = new Image();
        const hold = () => {
          if (img.complete) return;
          img.style.setProperty('--w', t.naturalWidth);
          img.style.setProperty('--h', t.naturalHeight);
          img.dataset.xlrPh = 'loading';
          processMediaModal();   // sized now: choose the layout without waiting for the full photo
        };
        t.onload = hold;
        t.src = url;
        img.style.background = `url("${url}") center / 100% 100% no-repeat`;
        img.addEventListener('load', () => {
          img.style.removeProperty('background');
          img.dataset.xlrPh = '';
        }, { once: true });
      }
    }
    if (panel.dataset.xlrMediaDone) return;
    const media = panel.querySelector('.med-tray img, .med-tray video, .med-tray .otd-video-unavailable');
    const tweet = panel.querySelector('.med-tweet');
    if (!tweet) return;
    if (!(media && media.getBoundingClientRect().height)) {   // media not sized yet — retry on load
      if (media && !media.dataset.xlrMediaBound) {
        media.dataset.xlrMediaBound = '1';
        media.addEventListener('load', processMediaModal);
        media.addEventListener('loadedmetadata', processMediaModal);
      }
      return;
    }
    panel.classList.toggle('otd-media-wide', tweet.scrollHeight - tweet.clientHeight > 8);
    panel.dataset.xlrMediaDone = '1';
  };

  // "Followed by your follows": every account ranked by how many of the people you follow follow
  // it, the number behind a profile's "Followed by X and N others you follow", for everyone at
  // once. friends/ids returns 5,000 ids a call (1,000 calls / 15 min), so the whole graph costs one
  // call per follow. By-id user lookups are Cloudflare-blocked, so handles come from friends/list
  // (50 calls / 15 min, 200 users a page): yours first, then whichever follow's list covers the most
  // still-unnamed accounts per page, until the budget runs out. Cached for a day.
  const FOF_TTL = 1000 * 60 * 60 * 24, FOF_TOP = 100;
  const api1 = (path) => XApi.get(`https://api.${location.hostname}/1.1/${path}`);

  const friendIds = async (uid) => {
    let ids = [], cursor = '-1';
    do {
      const r = await api1(`friends/ids.json?stringify_ids=true&count=5000&user_id=${uid}&cursor=${cursor}`);
      if (!r.ok) return ids; // protected accounts 401
      const j = await r.json();
      ids = ids.concat(j.ids);
      cursor = j.next_cursor_str;
    } while (cursor !== '0');
    return ids;
  };

  // Names outlive a rebuild: handles rarely change and friends/list is the scarce budget, so a
  // rebuilt ranking starts named and only new accounts (or ones a fetched page renames) cost calls.
  const fofNames = () => { try { return JSON.parse(localStorage.getItem('xlrFofNames')) || {}; } catch { return {}; } };
  const saveFof = (fof) => {
    localStorage.setItem('xlrFof', JSON.stringify(fof));
    const names = fofNames();
    for (const { id, n, name, img, bio } of fof.rows) if (n) names[id] = { n, name, img, bio };
    localStorage.setItem('xlrFofNames', JSON.stringify(names));
  };

  // The ranking itself, plus for each follow (and you) which ranked accounts its friends/list would
  // name and how many pages that costs, so names can keep filling in on later opens.
  async function buildFof(progress) {
    const me = users.me(), mine = await friendIds(me), graph = { [me]: mine };
    for (let i = 0; i < mine.length; i += 10) {
      await Promise.all(mine.slice(i, i + 10).map(async (u) => { graph[u] = await friendIds(u); }));
      progress(`Reading follow lists… ${Math.min(i + 10, mine.length)} / ${mine.length}`);
    }
    const counts = {};
    for (const u of mine) for (const v of graph[u]) if (v !== me) counts[v] = (counts[v] || 0) + 1;
    const following = new Set(mine), names = fofNames();
    const rows = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, FOF_TOP)
      .map(([id, c]) => ({ id, c, f: following.has(id), ...names[id] }));
    const ranked = new Set(rows.map(r => r.id)), cover = {}, cost = {};
    for (const [u, ids] of Object.entries(graph)) {
      const hits = ids.filter(v => ranked.has(v));
      if (hits.length) { cover[u] = hits; cost[u] = Math.ceil(ids.length / 200); }
    }
    const fof = { ts: Date.now(), total: mine.length, rows, cover, cost };
    saveFof(fof);
    return fof;
  }

  // Greedy: page through whichever friends/list names the most unnamed accounts per page, until
  // they're all named or the 50 / 15 min budget runs out.
  async function nameFof(fof) {
    const byId = Object.fromEntries(fof.rows.map(r => [r.id, r]));
    let budget = Infinity;
    for (;;) {
      const best = Object.keys(fof.cover)
        .map(u => ({ u, cover: fof.cover[u].filter(id => byId[id].bio === undefined).length, cost: fof.cost[u] }))
        .filter(x => x.cover && x.cost <= budget)
        .sort((a, b) => b.cover / b.cost - a.cover / a.cost)[0];
      if (!best) return;
      let cursor = '-1';
      do {
        const r = await api1(`friends/list.json?count=200&skip_status=true&include_user_entities=false&user_id=${best.u}&cursor=${cursor}`);
        budget = XApi.rateLimit(r)?.remaining || 0;
        if (!r.ok) return;
        const j = await r.json();
        for (const u of j.users) Object.assign(byId[u.id_str] || {}, { n: u.screen_name, name: u.name, img: u.profile_image_url_https, bio: u.description || '' });
        cursor = j.next_cursor_str;
      } while (cursor !== '0' && budget > 0);
      saveFof(fof);
    }
  }

  const fofDialog = document.createElement('dialog');
  fofDialog.className = 'xlr-fof';
  document.body.appendChild(fofDialog);
  // Backdrop clicks land on the dialog itself; picking an account closes it so TweetDeck's
  // rel="user" handler can open the profile popup, which would otherwise sit under the dialog.
  fofDialog.addEventListener('click', (e) => {
    if (e.target === fofDialog || e.target.closest('a')) fofDialog.close();
  });

  const escHtml = (s) => String(s).replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);

  // One badge on the avatar's corner, the strongest relationship winning: blocked, muted, followed.
  const fofBadgeSvg = (cls, label, d) => `<svg class="xlr-fof-badge ${cls}" viewBox="0 0 24 24" role="img" aria-label="${label}"><title>${label}</title><path d="${d}"/></svg>`;
  const fofBadge = (r) => r.b ? fofBadgeSvg('xlr-fof-blocked', 'Blocked', 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 3a7 7 0 0 1 5.6 11.2L7.8 6.4A7 7 0 0 1 12 5zM6.4 7.8l9.8 9.8A7 7 0 0 1 6.4 7.8z')
    : r.m ? fofBadgeSvg('xlr-fof-muted', 'Muted', 'M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.4.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z')
    : r.f ? fofBadgeSvg('', 'You follow them', 'M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z') : '';

  // Who you block and mute, as id sets. blocks/ids (50 / 15 min) and mutes/users/ids (15 / 15 min)
  // return 5,000 a page; too big to keep, so each open re-reads them and flags the ranked rows.
  const fofIdSet = async (path) => {
    const ids = new Set();
    let cursor = '-1';
    do {
      const r = await api1(`${path}?stringify_ids=true&cursor=${cursor}`);
      if (!r.ok) throw new Error(r.status);
      const j = await r.json();
      for (const id of j.ids) ids.add(id);
      cursor = j.next_cursor_str;
    } while (cursor !== '0');
    return ids;
  };

  // Your lists the account is already in, as small tags after the handle.
  const fofListTags = (id) => [...(listStore.memberOf(id) || [])].map(l => listStore.name(l)).filter(Boolean)
    .map(n => `<span class="xlr-fof-tag">${escHtml(n)}</span>`).join('');

  // Search box people rows (the bundle's typeahead_users) carry the same marks as these rows: the
  // relationship badge on the avatar and your lists as tags. Added in the observer's microtask, so
  // rows never paint without them.
  const decoratePeople = (list) => {
    const mutes = prefClient()?.mutes || {};
    for (const li of list.querySelectorAll('.xlr-ta-person[data-user-id]:not(.xlr-ta-done)')) {
      const id = li.dataset.userId;
      li.classList.add('xlr-ta-done');
      li.querySelector('.xlr-ta-avatar').insertAdjacentHTML('beforeend',
        fofBadge({ b: li.dataset.blocked === 'true', m: !!mutes[id], f: li.dataset.following === 'true' }));
      li.querySelector('.xlr-ta-handle').insertAdjacentHTML('beforeend', fofListTags(id));
    }
  };
  const peopleObserver = new MutationObserver(() => {
    const list = document.querySelector('.js-search-in-popover .js-typeahead-user-list');
    if (list) decoratePeople(list);
  });
  function watchPeople() {
    const list = document.querySelector('.js-search-in-popover .js-typeahead-user-list');
    if (!list || list.dataset.xlrWatched) return;
    list.dataset.xlrWatched = '1';
    peopleObserver.observe(list, { childList: true });
  }

  // The frame (title, switch, Refresh) is built once so the switch keeps focus and slides; each
  // redraw only rewrites the status lines and the list, which also keeps the list's scroll.
  fofDialog.innerHTML = `<div class="xlr-fof-head">
      <div><div class="xlr-fof-title">Followed by your follows</div><div class="xlr-fof-status"></div></div>
      <label class="xlr-fof-hide"><input type="checkbox" role="switch"> Hide accounts I follow or list</label>
      <button class="xlr-fof-refresh">Refresh</button>
    </div>
    <ol class="xlr-fof-list"></ol>`;
  fofDialog.querySelector('.xlr-fof-refresh').onclick = () => loadFof(true);

  function renderFof(fof, status) {
    const hide = localStorage.getItem('xlrFofHideFollowing') === '1';
    const rows = (fof?.rows || []).filter(r => !(hide && (r.f || fofListTags(r.id))));
    const unnamed = rows.filter(r => !r.n).length;
    fofDialog.querySelector('.xlr-fof-status').innerHTML = `<div class="xlr-fof-sub">${status ? escHtml(status)
        : `How many of the ${fof.total} people you follow follow each account · updated ${new Date(fof.ts).toLocaleString()}`}</div>
      ${!status && unnamed ? `<div class="xlr-fof-sub">${unnamed} names haven’t loaded yet. X limits name lookups per 15 minutes, so reopen this later to fill them in.</div>` : ''}`;
    fofDialog.querySelector('.xlr-fof-refresh').disabled = !!status;
    fofDialog.querySelector('.xlr-fof-list').innerHTML = rows.map(r => `<li>
        <span class="xlr-fof-count" title="Followed by ${r.c} of the ${fof.total} people you follow">${r.c}</span>
        ${r.n
          ? `<a href="https://twitter.com/${r.n}" rel="user" target="_blank"><span class="xlr-fof-avatar"><img src="${escHtml(r.img)}" alt="">${fofBadge(r)}</span><span class="xlr-fof-names"><b>${escHtml(r.name)}</b><span class="xlr-fof-handle"><span>@${r.n}</span>${fofListTags(r.id)}</span>${r.bio ? `<span class="xlr-fof-bio">${escHtml(r.bio)}</span>` : ''}</span></a>`
          : `<a href="https://x.com/i/user/${r.id}" target="_blank"><span class="xlr-fof-names"><b>Name not loaded</b><span>Open on X</span></span></a>`}
      </li>`).join('');
    const toggle = fofDialog.querySelector('.xlr-fof-hide input');
    toggle.checked = hide;
    toggle.onchange = () => {
      localStorage.setItem('xlrFofHideFollowing', toggle.checked ? '1' : '0');
      renderFof(fof, status);
    };
  }

  let fofLoading = null;
  const loadFof = (force) => fofLoading ??= (async () => {
    let fof = null;
    try { fof = JSON.parse(localStorage.getItem('xlrFof')); } catch {}
    try {
      if (!fof?.cover || force || Date.now() - fof.ts > FOF_TTL) {
        renderFof(fof, 'Reading follow lists…');
        fof = await buildFof((s) => renderFof(fof, s));
      }
      // Bios backfill quietly; only missing names hold the list in a loading state.
      if (fof.rows.some(r => r.bio === undefined)) {
        renderFof(fof, fof.rows.some(r => !r.n) ? 'Looking up names…' : undefined);
        await nameFof(fof);
      }
      renderFof(fof);
      try {
        const [blocked, muted] = await Promise.all([fofIdSet('blocks/ids.json'), fofIdSet('mutes/users/ids.json')]);
        for (const r of fof.rows) { r.b = blocked.has(r.id); r.m = muted.has(r.id); }
        saveFof(fof);
        renderFof(fof);
      } catch {} // rate-limited: keep the last known flags
      // List tags: memberships already known show at once; only accounts never looked up cost a
      // ListOwnerships call (500 / 15 min), a few at a time, redrawing as they land.
      await listStore.ready;
      const unknown = fof.rows.filter(r => !listStore.memberOf(r.id));
      try {
        for (let i = 0; i < unknown.length; i += 5) {
          await Promise.all(unknown.slice(i, i + 5).map(r => listStore.membership(r.id)));
          renderFof(fof);
        }
      } catch {}
    } catch {
      renderFof(fof, 'Couldn’t read follow lists. Try again in 15 minutes.');
    } finally {
      fofLoading = null;
    }
  })();

  const leaderboardSvg = mkSvg('M16 11V3H8v6H2v12h20V11h-6zm-6-6h4v14h-4V5zm-6 6h4v8H4v-8zm16 8h-4v-6h4v6z');
  function injectFofNav() {
    const nav = document.querySelector('.app-navigator');
    if (!nav || nav.querySelector('.xlr-fof-nav')) return;
    const link = document.createElement('a');
    link.className = 'link-clean cf app-nav-link padding-h--16 padding-v--2 xlr-fof-nav';
    link.title = 'Followed by your follows';
    link.innerHTML = `<div class="obj-left margin-l--2"><i class="icon icon-medium"></i></div>
      <div class="nbfc padding-ts hide-condensed txt-size--14 txt-bold app-nav-link-text">Followed by your follows</div>`;
    link.querySelector('i').appendChild(leaderboardSvg.cloneNode(true));
    link.onclick = () => { fofDialog.showModal(); loadFof(); };
    nav.insertBefore(link, nav.querySelector('[data-drawer="accountSettings"]'));
  }

  // TweetDeck pins the column list to the top of the sidebar and this nav group to the bottom, so a
  // short column list leaves a gap under its "+". Tuck the group up under it instead, leaving the
  // spare room above the avatar; once the list overflows and scrolls, TweetDeck's layout applies.
  function tuckNav() {
    const nav = document.querySelector('.app-navigator');
    const scroller = document.querySelector('.js-column-nav-scroller');
    const add = scroller?.querySelector('.js-header-add-column');
    if (!nav?.offsetParent || !add) return;
    nav.style.top = nav.style.bottom = '';
    if (scroller.classList.contains('column-navigator-overflow') || !add.offsetParent) return;
    const top = add.getBoundingClientRect().bottom - nav.offsetParent.getBoundingClientRect().top;
    if (top < nav.offsetTop) Object.assign(nav.style, { top: `${top}px`, bottom: 'auto' });
  }
  window.addEventListener('resize', () => setTimeout(tuckNav, 400)); // after TweetDeck re-checks overflow

  let scanQueued = false;
  // Clear the flag in finally: a throw mid-scan used to leave it set, so the observer never
  // queued another scan and every header/tweet decoration silently stopped until a reload.
  const scan = () => { try { scanBody(); } finally { scanQueued = false; } };
  const scanBody = () => {
    document.querySelectorAll('article.stream-item').forEach((a) => { process(a); if (OTD) { recoverMutedQuote(a); injectNotes(a); } });
    document.querySelectorAll('.prf-actions').forEach(processProfile);
    document.querySelectorAll('.prf-bio').forEach(linkifyBio);
    document.querySelectorAll('.js-column-header').forEach(processColumnHeader);
    syncKindToggles();
    syncUserView();
    fillPreview();
    document.querySelectorAll('button[onclick="exportState()"]').forEach(b => injectWeights(b.parentElement));
    processMediaModal();
    injectFofNav();
    watchPeople();
    tuckNav();
    syncListColumns();
    updateButtonStates();
  };

  const observer = new MutationObserver(() => {
    if (!scanQueued) { scanQueued = true; requestAnimationFrame(scan); }
  });

  document.addEventListener('input', (e) => {
    if (e.target.matches?.(EDIT_BOX)) updateButtonStates();
  });

  // The lightbox is a compact card now, not a full-screen panel, so clicking the dark
  // scrim around it must dismiss it (the way clicking the old full-bleed panel did).
  document.addEventListener('click', (e) => {
    const scrim = e.target.closest?.('.js-mediatable.ovl-block');
    if (scrim && !e.target.closest('.med-fullpanel')) {
      scrim.querySelector('.mdl-dismiss-media, .js-dismiss')?.click();
    }
  });

  // YouTube videos open on YouTube rather than playing inside TweetDeck. A preview click would
  // open the media gallery's autoplaying embed: stop it in the capture phase, before TweetDeck's
  // rel="mediaPreview" handler, so the link's own target=_blank opens the video. The detail view
  // embeds a player outright, so render it as narrow columns do: the same thumbnail link.
  document.addEventListener('click', (e) => {
    if (e.target.closest?.('.js-media-image-link:is([href*="youtube.com/"], [href*="youtu.be/"])')) e.stopPropagation();
  }, true);
  const detailMedia = TD.services.TwitterMedia.prototype.getDetailViewTemplateAndParams;
  TD.services.TwitterMedia.prototype.getDetailViewTemplateAndParams = function (chirpId, sensitive, opts) {
    return detailMedia.call(this, chirpId, sensitive, this.service === 'youtube' ? { ...opts, usingNarrowColumns: true } : opts);
  };
  // TweetDeck's YouTube pattern only caught youtube.com/watch links (its youtu.be branch misses
  // https://), so youtu.be, /live/ and /shorts/ links fell back to X's link card. fromURL reads
  // the id from ?v= on watch links and from the last path segment otherwise.
  TD.services.TwitterMedia.SERVICES.youtube =
    /^(?:https?:\/\/)?(?:(?:www|m)\.)?(?:youtube\.com\/(?:watch\?|live\/|shorts\/)|youtu\.be\/)[\w-]/;

  // Add a User column: Replies / Retweets switches in the modal's button bar, beside "Add column".
  // Each sets the preview column's own content filter (so the preview updates, the added column
  // keeps it, and its options panel can change it later), and is remembered for the next one.
  const HIDE_KEY = 'OTDuserColumnHide';
  const KINDS = [['replies', 'Replies', 'setIncludeReplies'], ['retweets', 'Retweets', 'setIncludeRTs']];
  const hiddenKinds = () => { try { return JSON.parse(localStorage[HIDE_KEY]) || {}; } catch { return {}; } };
  const withKinds = (filter, hide) => {
    for (const [key, , set] of KINDS) filter.content[set](!hide[key]);
    return filter;
  };
  const genericTwitter = TD.components.TemporaryColumn.prototype.genericTwitter;
  TD.components.TemporaryColumn.prototype.genericTwitter = function (type, ...rest) {
    if (type !== TD.controller.columnManager.TWEETS) return genericTwitter.call(this, type, ...rest);
    const init = this._init;
    this._init = (opts) => init.call(this, { ...opts, searchFilter: withKinds(new TD.vo.SearchFilter(), hiddenKinds()) });
    genericTwitter.call(this, type, ...rest);
    this.column.otdKindToggles = true;
  };
  // Opened for a given person (a profile's "View tweets"), the picker has nothing left to pick:
  // the modal drops it and is that person's view (syncUserView, xlr.css).
  const genericGo = TD.components.OpenTwitterGeneric.prototype.go;
  TD.components.OpenTwitterGeneric.prototype.go = function (type, path, params) {
    if (params.screenName && this.type === TD.controller.columnManager.TWEETS) {
      this.$node.addClass('otd-user-preview').attr('data-otd-user', params.screenName);
    }
    return genericGo.apply(this, arguments);
  };
  // The user view's header is the person, not "Add a User column": avatar and name (a profile link)
  // with Follow / Mute beside them; the bar above the tweets keeps only the Replies / Retweets switches.
  function syncUserView() {
    const view = document.querySelector('#open-modal .mdl-column-rhs.otd-user-preview');
    const header = view?.closest('.mdl').querySelector('.mdl-header');
    if (!header || header.querySelector('.otd-uv')) return;
    const username = view.dataset.otdUser;
    const title = header.querySelector('.mdl-header-title');
    title.innerHTML = `<a class="otd-uv" rel="user"><img class="otd-uv-avatar" alt="">
      <span class="otd-uv-names"><b class="xlr-hc-name"></b><span class="xlr-hc-sub"><span class="xlr-hc-handle"></span>
      <span class="xlr-hc-fy" hidden>Follows you</span></span></span></a>`;
    const head = title.querySelector('.otd-uv');
    head.href = `https://twitter.com/${username}`;
    head.querySelector('.xlr-hc-name').textContent = username;
    head.querySelector('.xlr-hc-handle').textContent = '@' + username;
    users.byHandle(username)?.then((u) => {
      if (!u) return;
      head.querySelector('.otd-uv-avatar').src = hcAvatar(u);
      const name = head.querySelector('.xlr-hc-name');
      name.textContent = u.name;
      if (u.verified) name.appendChild(verifiedSvg.cloneNode(true));
      if (u.id_str === users.me()) return;
      const { follow, mute, rel } = followMute(username);
      const actions = document.createElement('div');
      actions.className = 'otd-uv-actions';
      actions.append(mute.btn, follow.btn);
      header.querySelector('.mdl-dismiss').before(actions);
      rel.then((r) => { head.querySelector('.xlr-hc-fy').hidden = !r.followed_by; });
    }, () => {});
  }
  const previewColumn = () =>
    TD.controller.columnManager.get(document.querySelector('#open-modal .column-temp[data-column]')?.getAttribute('data-column'));
  // The button bar outlives the menus (Back leads to other column types), so mount and unmount.
  function syncKindToggles() {
    const bar = document.querySelector('#open-modal .mdl-buttonbar');
    const box = bar?.querySelector('.otd-kinds');
    if (!previewColumn()?.otdKindToggles) return box?.remove();
    if (!bar || box) return;
    const kinds = document.createElement('div');
    kinds.className = 'otd-kinds';
    for (const [key, label] of KINDS) {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.setAttribute('role', 'switch');
      sw.className = 'otd-switch';
      sw.textContent = label;
      const sync = () => sw.setAttribute('aria-checked', String(!hiddenKinds()[key]));
      sync();
      sw.onclick = () => {
        const hide = { ...hiddenKinds(), [key]: !hiddenKinds()[key] };
        localStorage[HIDE_KEY] = JSON.stringify(hide);
        sync();
        const column = previewColumn();
        if (!column) return;
        column.otdPages = 0;   // fewer kinds shown may need more pages to fill the view again
        column.updateSearchFilter(withKinds(column.getSearchFilter(), hide));
      };
      kinds.append(sw);
    }
    bar.querySelector('.js-add-column')?.before(kinds);
  }
  // X sends 20 posts a page and the switches filter them after they land, so someone who mostly
  // retweets or replies can leave a tweet or two, and TweetDeck only pages on scroll. Page on until
  // ten tweets show, at most 5 pages (100 posts) a view.
  function fillPreview() {
    const column = previewColumn();
    if (!column?.otdKindToggles || column.state !== 'polling' || column.isFetchingOlderUpdates) return;
    if (column.updateArray.length >= 10 || (column.otdPages ??= 0) >= 5) return;
    column.otdPages++;
    column.doInfiniteScroll();
  }

  observer.observe(document.body, { childList: true, subtree: true });
  listStore.ready.then(scan);
})();
