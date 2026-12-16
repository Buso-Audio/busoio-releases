/*
 * BUSOIO release notes
 * ---------------------------------------------------------------------------
 * Reads the releases of both BUSOIO repos from the GitHub API, in the
 * visitor's browser, and renders them as one list, newest first. Publishing a
 * release on GitHub is all it takes to put it on this page.
 *
 * - No token. The API is read anonymously. A repo that can't be read that way
 *   (a private one) has no releases on the page, which is right: its download
 *   links wouldn't work for a visitor either.
 * - Rate limit. GitHub allows 60 anonymous calls an hour per visitor IP. Each
 *   repo's answer is kept in localStorage for an hour, so a reload inside the
 *   hour makes no call at all.
 * - Fallback. When a call fails (403 rate limit, outage, timeout), the last
 *   answer kept in localStorage is used however old it is, and failing that
 *   release-notes.json, the snapshot committed beside this file. The page says
 *   so when it shows either.
 * - Release bodies are Markdown, turned into HTML by the small renderer at the
 *   bottom. It escapes everything first and only ever emits a fixed set of
 *   tags, so a release body can't inject markup or script.
 * - Supported apps. The Supported apps tab lists them for each platform, read
 *   from the same daw-support.json as "Works with your software" on
 *   busoaudio.com, so the two always list the same apps. The file holds only
 *   the current list, not one per release, so it has a tab of its own, and the
 *   newest release of each platform links to it. A file that can't be read
 *   leaves its platform out of the tab, and nothing else changes.
 */
'use strict';

(() => {
  const SOURCES = [
    {
      platform: 'macOS',
      repo: 'Buso-Audio/BUSOIO-Release',
      installer: /\.dmg$/i,
      requires: 'macOS 13 or later',
      megabyte: 1000 * 1000,     // as Finder counts, so the size matches the download
      appList: 'https://raw.githubusercontent.com/Buso-Audio/BUSOIO-Release/main/daw-support.json',
      everyApp: 'Every Mac application',
    },
    {
      platform: 'Windows',
      repo: 'Buso-Audio/busoio-releases',
      installer: /-Setup\.exe$/i,
      requires: 'Windows 10 or later, 64-bit',
      megabyte: 1024 * 1024,     // as Explorer (and GitHub) count
      appList: 'https://raw.githubusercontent.com/Buso-Audio/busoio-releases/main/daw-support.json',
      everyApp: 'Every Windows application',
    },
  ];

  const API = 'https://api.github.com/repos/';
  const SNAPSHOT = 'release-notes.json';
  const CACHE_KEY = 'busoio-release-notes:v1:';
  const CACHE_FOR = 60 * 60 * 1000;   // one hour
  const TIMEOUT = 8000;
  const VISIBLE = 5;                  // versions shown before "Show older versions"

  const DATE = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });

  // ---------------------------------------------------------------- loading

  async function main() {
    byId('tabs').hidden = false;   // hidden in the HTML: without this script they can't work
    showTab(isApps(hashId()));
    // The supported-apps lists load at the same time as the releases and fill
    // their tab as soon as both are in.
    const apps = Promise.all(SOURCES.map((src) => loadAppList(src))).then(showAppLists);
    const newest = await showReleases();

    // The newest release of each platform with a list links to it. The jump to
    // a linked version or platform waits for the lists: they usually arrive
    // with the releases, and then nothing can push the target down after it.
    for (const src of await apps) {
      const section = newest.get(src.platform);
      if (section) {
        section.append(el('p', { class: 'also' }, el('a', { href: `#${appsId(src)}` }, 'See supported apps')));
      }
    }
    follow(true);
  }

  // Both repos' releases on the page. Returns the section of each platform's
  // newest release, by platform.
  async function showReleases() {
    const results = await Promise.all(SOURCES.map((src) => load(src).catch(() => null)));
    if (results.every((res) => res === null)) {
      renderFailure();
      return new Map();
    }

    let releases = [];
    let asOf = null;              // set when anything shown is older than this visit
    results.forEach((res, i) => {
      if (!res) return;
      if (res.asOf && (!asOf || res.asOf < asOf)) asOf = res.asOf;
      for (const raw of res.releases) {
        const release = toRelease(SOURCES[i], raw);
        if (release) releases.push(release);
      }
    });

    releases.sort((a, b) => b.date - a.date);
    const ids = new Set();
    releases = releases.filter((r) => (ids.has(r.id) ? false : (ids.add(r.id), true)));

    document.documentElement.dataset.releaseSources =
      results.map((res, i) => `${SOURCES[i].platform}:${res ? res.from : 'failed'}`).join(' ');

    const newest = render(releases);
    if (asOf) showAsOf(asOf);
    return newest;
  }

  // One repo's releases: from the cache if it is under an hour old, else from
  // GitHub. When GitHub can't be reached, from the newer of what this browser
  // kept last time and the snapshot: after a release, the snapshot is newer
  // than a visitor's week-old copy.
  async function load(src) {
    const cached = readCache(src.repo);
    if (cached && Date.now() - cached.savedAt < CACHE_FOR) {
      return { releases: cached.releases, from: 'cache' };
    }
    try {
      const releases = await fetchReleases(src.repo);
      writeCache(src.repo, releases);
      return { releases, from: 'github' };
    } catch (err) {
      console.warn(`BUSOIO release notes: ${src.repo}: ${err.message}`);
      const snapshot = await loadSnapshot();
      const fromSnapshot = snapshot && snapshot.repos && snapshot.repos[src.repo];
      const snapshotTime = snapshot ? Date.parse(snapshot.generated) : NaN;
      const snapshotUsable = Array.isArray(fromSnapshot) && !Number.isNaN(snapshotTime);

      if (cached && (!snapshotUsable || cached.savedAt >= snapshotTime)) {
        return { releases: cached.releases, from: 'stale-cache', asOf: new Date(cached.savedAt) };
      }
      if (snapshotUsable) {
        return { releases: fromSnapshot, from: 'snapshot', asOf: new Date(snapshotTime) };
      }
      throw err;
    }
  }

  async function fetchReleases(repo) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT);
    try {
      const res = await fetch(`${API}${repo}/releases?per_page=100`, {
        headers: { Accept: 'application/vnd.github+json' },
        signal: abort.signal,
      });
      // 404: private, renamed or gone. Anonymously there is nothing to show.
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error('GitHub sent something other than a list of releases');
      return data.map(trim);
    } finally {
      clearTimeout(timer);
    }
  }

  // Only what the page uses: keeps localStorage small, and gives the cache and
  // the snapshot the same shape as a live answer.
  function trim(r) {
    return {
      tag_name: r.tag_name,
      name: r.name,
      published_at: r.published_at,
      draft: !!r.draft,
      prerelease: !!r.prerelease,
      body: r.body || '',
      html_url: r.html_url,
      assets: (r.assets || []).map((a) => ({
        name: a.name,
        size: a.size,
        browser_download_url: a.browser_download_url,
      })),
    };
  }

  let snapshotPromise = null;
  function loadSnapshot() {
    if (!snapshotPromise) {
      snapshotPromise = fetch(SNAPSHOT)
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null);
    }
    return snapshotPromise;
  }

  function readCache(repo) {
    try {
      const kept = JSON.parse(localStorage.getItem(CACHE_KEY + repo));
      if (kept && typeof kept.savedAt === 'number' && Array.isArray(kept.releases)) return kept;
    } catch (_) {
      // storage blocked or the entry is damaged: behave as if there were none
    }
    return null;
  }

  function writeCache(repo, releases) {
    try {
      localStorage.setItem(CACHE_KEY + repo, JSON.stringify({ savedAt: Date.now(), releases }));
    } catch (_) {
      // storage full or blocked: the page still works, it just asks GitHub next time
    }
  }

  // A platform's supported-apps list, or null when there is none to show: the
  // file isn't published yet (404), can't be reached, or lacks the tiers and
  // daws lists that busoaudio.com needs too.
  async function loadAppList(src) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT);
    try {
      const res = await fetch(src.appList, { signal: abort.signal });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`answered ${res.status}`);
      const data = await res.json();
      if (!data || !Array.isArray(data.tiers) || !Array.isArray(data.daws)) {
        throw new Error('no tiers or daws list');
      }
      return data;
    } catch (err) {
      console.warn(`BUSOIO release notes: ${src.appList}: ${err.message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // A GitHub release as the page shows it, or null for one it doesn't show:
  // drafts, pre-releases (betas for testers), and anything malformed.
  function toRelease(src, raw) {
    if (!raw || raw.draft || raw.prerelease) return null;
    const version = String(raw.tag_name || '').trim().replace(/^v/i, '');
    const date = new Date(raw.published_at);
    if (!version || Number.isNaN(date.getTime())) return null;

    const asset = (raw.assets || []).find((a) =>
      a && src.installer.test(a.name || '') && isHttps(a.browser_download_url));

    return {
      platform: src.platform,
      version,
      id: `${src.platform}-${version}`.toLowerCase().replace(/[^a-z0-9.-]+/g, '-'),
      date,
      body: typeof raw.body === 'string' ? raw.body : '',
      requires: src.requires,
      megabyte: src.megabyte,
      download: asset ? { name: asset.name, size: asset.size, url: asset.browser_download_url } : null,
    };
  }

  // -------------------------------------------------------------- rendering

  // Returns the section of each platform's newest release, by platform.
  function render(releases) {
    const table = byId('versions');
    const list = byId('releases');
    const newest = new Map();
    table.replaceChildren();
    list.replaceChildren();

    if (!releases.length) {
      table.append(el('tr', { class: 'status' }, el('td', { colspan: '2' }, 'No releases yet.')));
      return newest;
    }

    releases.forEach((r, i) => {
      const latest = !newest.has(r.platform);
      const older = i >= VISIBLE;
      const title = `${r.version} (${r.platform})`;

      const row = el('tr', older ? { class: 'older' } : {},
        el('td', {}, el('div', { class: 'name' },
          el('a', { href: `#${r.id}` }, title),
          latest ? el('span', { class: 'badge' }, 'Latest') : null)),
        el('td', {}, when(r.date)));

      const notes = el('div', { class: 'notes' });
      notes.innerHTML = markdown(withoutTitleLine(r.body, r.version));

      const section = el('article', { class: older ? 'rel older' : 'rel', id: r.id },
        el('h2', {}, `Version ${title}`),
        el('p', { class: 'date' }, when(r.date)),
        notes,
        r.download ? downloadLine(r, latest) : null);

      if (older) {
        row.hidden = true;
        section.hidden = true;
      }
      if (latest) newest.set(r.platform, section);
      table.append(row);
      list.append(section);
    });

    const more = byId('showmore');
    more.hidden = releases.length <= VISIBLE;
    more.onclick = () => setExpanded(more.getAttribute('aria-expanded') !== 'true');
    return newest;
  }

  function downloadLine(r, latest) {
    const mb = megabytes(r.download.size, r.megabyte);
    return el('p', { class: 'dl' },
      el('a', { href: r.download.url }, `Download ${r.version} for ${r.platform}`),
      ' — ',
      el('span', { class: 'file' }, mb ? `${r.download.name}, ${mb}` : r.download.name),
      // The requirement is only known for the current release; older ones may have differed.
      latest ? ` · ${r.requires}` : null);
  }

  function renderFailure() {
    byId('versions').replaceChildren(el('tr', { class: 'status' }, el('td', { colspan: '2' },
      'The releases couldn’t be loaded just now. They are also on GitHub: ',
      el('a', { href: 'https://github.com/Buso-Audio/BUSOIO-Release/releases' }, 'macOS'),
      ' and ',
      el('a', { href: 'https://github.com/Buso-Audio/busoio-releases/releases' }, 'Windows'),
      '.')));
  }

  function showAsOf(date) {
    const note = byId('source');
    note.textContent = `GitHub couldn’t be reached, so this is the list as it was on ${DATE.format(date)}.`;
    note.hidden = false;
  }

  function setExpanded(open) {
    for (const node of document.querySelectorAll('.older')) node.hidden = !open;
    const more = byId('showmore');
    more.setAttribute('aria-expanded', String(open));
    more.textContent = open ? 'Show fewer versions' : 'Show older versions';
  }

  // ------------------------------------------------------------------- tabs
  //
  // The address says what shows: #supported-apps the Supported apps tab,
  // #supported-apps-windows that tab at one platform, anything else the release
  // notes, at the version it names (#macos-2.3.2) if it names one. A link
  // straight to a version or platform has to work even though the sections
  // only exist once their data has loaded, and even when the version is one of
  // the older ones that start hidden.

  const APPS = 'supported-apps';

  function follow(onLoad) {
    const id = hashId();
    const apps = isApps(id);
    const switched = showTab(apps);
    const back = history.state && history.state.y;   // see remember()
    let target = id && document.getElementById(id);
    if (!onLoad && switched && Number.isFinite(back)) {
      target = null;   // back where a link to the other tab was followed
    } else if (target && target.classList.contains('rel')) {
      if (!onLoad && !switched && !target.hidden) return;   // the browser has already scrolled to it
      if (target.hidden) setExpanded(true);
    } else if (target && target.classList.contains('platform')) {
      if (!onLoad && !switched) return;                     // the browser has already scrolled to it
    } else if (apps || id === 'release-notes') {
      // A tab: bring the tabs into sight on load, or when the tab has just
      // changed while they were out of sight above.
      target = byId('tabs');
      if (!onLoad && (!switched || target.getBoundingClientRect().top >= 0)) return;
    } else {
      return;
    }
    // Jump straight there on load, as the browser would have had the section
    // existed yet, and when the tab has just changed under the reader. Smooth
    // scrolling stalls in a tab opened in the background.
    const root = document.documentElement;
    if (onLoad || switched) root.classList.add('jump');
    if (target) target.scrollIntoView({ block: 'start' });
    else window.scrollTo(0, back);
    root.classList.remove('jump');
    // The link that led here is gone with the release notes: keep the keyboard here.
    if (!onLoad && target && target.classList.contains('platform')) target.focus({ preventScroll: true });
  }

  // A link to the other tab first notes where the reader is, so Back can
  // return them there. The browser can't: when it scrolls back, the page is
  // still the other tab's, and often shorter.
  function remember(event) {
    const link = event.target.closest('a[href^="#"]');
    if (link && isApps(link.hash.slice(1)) === byId('apps-view').hidden) history.replaceState({ y: scrollY }, '');
  }

  // Shows the supported apps or the release notes. Returns whether that changed.
  function showTab(apps) {
    const appsView = byId('apps-view');
    if (appsView.hidden === !apps) return false;
    appsView.hidden = !apps;
    byId('notes-view').hidden = apps;
    for (const tab of byId('tabs').querySelectorAll('a')) {
      if ((tab.hash === `#${APPS}`) === apps) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
    return true;
  }

  function hashId() {
    try { return decodeURIComponent(location.hash.slice(1)); } catch (_) { return ''; }   // broken: as if none
  }

  function isApps(id) {
    return id === APPS || id.startsWith(`${APPS}-`);
  }

  // Where a platform's list is: #supported-apps-macos.
  function appsId(src) {
    return `${APPS}-${src.platform.toLowerCase()}`;
  }

  // --------------------------------------------------------- supported apps
  //
  // The Supported apps tab: for each platform, the list as busoaudio.com shows
  // it in "Works with your software". One row for each tier, in the order of
  // the file, with the tier's apps in the order of the file. A tier with no
  // apps is left out, except the universal one, which covers every app. A
  // click on an app shows what BUSOIO does in it. Every text from the file
  // goes on the page as text, never as HTML.

  const SHOWN = new Set(['daw', 'mixer', 'controller']);        // as busoaudio.com: no browsers
  const TIER_COLORS = new Set(['advanced', 'enhanced', 'basic']);  // styles.css has a colour for each

  // Fills the tab, one section per platform that has a list. Returns the
  // sources of those platforms.
  function showAppLists(lists) {
    const shown = [];
    const sections = [];
    SOURCES.forEach((src, i) => {
      const section = lists[i] && appList(src, lists[i]);
      if (section) {
        shown.push(src);
        sections.push(section);
      }
    });
    byId('apps-view').replaceChildren(...(sections.length ? sections
      : [el('p', { class: 'status' }, 'The supported apps couldn’t be loaded just now.')]));
    return shown;
  }

  function appList(src, data) {
    const apps = data.daws.filter((app) => app && isText(app.name) && SHOWN.has(app.category));
    let open = null;   // the button and panel of the one app whose details show

    const rows = [];
    data.tiers.forEach((tier, t) => {
      if (!tier || !isText(tier.label)) return;
      const universal = tier.universal === true;
      const mine = apps.filter((app) => app.tier === tier.id);
      if (!mine.length && !universal) return;

      const panel = el('div', { class: 'panel', id: `${appsId(src)}-${t}` });
      panel.hidden = true;
      const tag = (name, cls, details) => {
        const button = el('button',
          { type: 'button', class: cls, 'aria-expanded': 'false', 'aria-controls': panel.id }, name);
        button.onclick = () => {
          const same = open && open.button === button;
          if (open) {
            open.button.setAttribute('aria-expanded', 'false');
            open.panel.hidden = true;
            open = null;
          }
          if (same) return;
          panel.replaceChildren(...details().filter((node) => node));
          panel.hidden = false;
          button.setAttribute('aria-expanded', 'true');
          open = { button, panel };
        };
        return el('li', {}, button);
      };

      const tags = el('ul', { class: 'tags', 'aria-label': `${tier.label} applications` });
      if (universal) {
        tags.append(tag(src.everyApp, 'every', () => [
          el('p', { class: 'who' }, el('strong', {}, src.everyApp)),
          isText(tier.description) ? el('p', { class: 'about' }, tier.description) : null,
          controlsList(tier.features),
        ]));
      }
      for (const app of mine) {
        tags.append(tag(app.name, 'app', () => [
          el('p', { class: 'who' },
            el('strong', {}, app.name),
            isText(app.vendor) ? el('span', {}, ` · ${app.vendor}`) : null),
          controlsList(app.controls),
          isText(app.note) ? el('p', { class: 'note' }, app.note) : null,
        ]));
      }

      const row = el('div', { class: 'tier' },
        el('div', { class: 'level' },
          el('h3', {}, tier.label),
          isText(tier.summary) ? el('p', {}, tier.summary) : null),
        tags,
        panel);
      if (TIER_COLORS.has(tier.id)) row.dataset.tier = tier.id;
      rows.push(row);
    });
    if (!rows.length) return null;

    const updated = dayOf(data.generated);
    return el('section', { class: 'platform', id: appsId(src), tabindex: '-1', 'aria-labelledby': `${appsId(src)}-title` },
      el('h2', { id: `${appsId(src)}-title` }, src.platform),
      el('div', { class: 'tiers' }, ...rows),
      updated ? el('p', { class: 'updated' }, 'Updated ', when(updated)) : null);
  }

  // An app's controls or a tier's features: each a title and a detail.
  function controlsList(items) {
    const shown = (Array.isArray(items) ? items : []).filter((item) => item && isText(item.title));
    if (!shown.length) return null;
    return el('ul', { class: 'controls' }, ...shown.map((item) =>
      el('li', {}, el('strong', {}, item.title), isText(item.detail) ? ` ${item.detail}` : null)));
  }

  // ----------------------------------------------------------------- helpers

  function byId(id) {
    return document.getElementById(id);
  }

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs || {})) node.setAttribute(name, value);
    for (const child of children) if (child !== null && child !== undefined) node.append(child);
    return node;
  }

  function when(date) {
    return el('time', { datetime: date.toISOString().slice(0, 10) }, DATE.format(date));
  }

  function megabytes(bytes, megabyte) {
    if (!(bytes > 0)) return '';
    const mb = bytes / megabyte;
    return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
  }

  function isHttps(url) {
    return typeof url === 'string' && /^https:\/\//i.test(url);
  }

  function isText(value) {
    return typeof value === 'string' && value.trim() !== '';
  }

  // A day written as 2026-11-07, or null.
  function dayOf(text) {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(text) : null;
    return date && !Number.isNaN(date.getTime()) ? date : null;
  }

  // The changelog section pasted into a release may start with its own
  // "## 2.3.2 (Build 21)" line; the page already titles every release.
  function withoutTitleLine(body, version) {
    const lines = body.replace(/\r\n?/g, '\n').split('\n');
    const first = lines.findIndex((line) => line.trim() !== '');
    if (first >= 0 && /^\s{0,3}#{1,6}\s/.test(lines[first]) && lines[first].includes(version)) {
      lines.splice(first, 1);
    }
    return lines.join('\n');
  }

  // ---------------------------------------------------------------- markdown
  //
  // The subset the changelogs use: headings, bullet and numbered lists,
  // paragraphs, **bold**, *italic*, `code`, [links](https://...) and bare
  // https links. Every heading becomes an <h3> section label. Horizontal rules
  // are dropped (the page draws its own). Anything else, raw HTML included,
  // comes out as plain, escaped text.

  function markdown(source) {
    const out = [];
    let para = [];
    let list = null;   // { tag: 'ul' | 'ol', items: [] }

    const endPara = () => {
      if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`);
      para = [];
    };
    const endList = () => {
      if (list) {
        out.push(`<${list.tag}>${list.items.map((item) => `<li>${inline(item)}</li>`).join('')}</${list.tag}>`);
      }
      list = null;
    };

    for (const raw of source.replace(/\r\n?/g, '\n').split('\n')) {
      const line = raw.trimEnd();
      let m;
      if (!line.trim()) {
        endPara(); endList();
      } else if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
        endPara(); endList();
      } else if ((m = /^\s{0,3}#{1,6}\s+(.*?)(\s+#+)?\s*$/.exec(line))) {
        endPara(); endList();
        out.push(`<h3>${inline(m[1])}</h3>`);
      } else if ((m = /^\s*([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(line))) {
        endPara();
        const tag = /\d/.test(m[1]) ? 'ol' : 'ul';
        if (list && list.tag !== tag) endList();
        if (!list) list = { tag, items: [] };
        list.items.push(m[2]);
      } else if (list && /^\s+\S/.test(line)) {
        list.items[list.items.length - 1] += ` ${line.trim()}`;   // wrapped list item
      } else {
        endList();
        para.push(line.trim());
      }
    }
    endPara();
    endList();
    return out.join('');
  }

  const INLINE = /`([^`]+)`|\[([^\]]+)\]\(([^()\s]+)\)|(https:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]])/g;
  const SAFE_LINK = /^(?:https:\/\/|mailto:|#)/i;

  function inline(text) {
    let html = '';
    let last = 0;
    for (const m of text.matchAll(INLINE)) {
      html += emphasis(escapeHtml(text.slice(last, m.index)));
      const [, code, label, href, bare] = m;
      if (code !== undefined) {
        html += `<code>${escapeHtml(code)}</code>`;
      } else if (label !== undefined) {
        html += SAFE_LINK.test(href)
          ? `<a href="${escapeHtml(href)}">${emphasis(escapeHtml(label))}</a>`
          : emphasis(escapeHtml(label));
      } else {
        html += `<a href="${escapeHtml(bare)}">${escapeHtml(bare)}</a>`;
      }
      last = m.index + m[0].length;
    }
    return html + emphasis(escapeHtml(text.slice(last)));
  }

  // Runs on text that is already escaped, so it can only add <strong> and <em>.
  function emphasis(html) {
    return html
      .replace(/\*\*(\S(?:.*?\S)?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*(\S(?:[^*]*?\S)?)\*(?![*\w])/g, '$1<em>$2</em>');
  }

  const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (c) => ESCAPES[c]);
  }

  // ------------------------------------------------------------------- start

  window.addEventListener('hashchange', () => follow(false));
  document.addEventListener('click', remember);
  main().catch((err) => {
    console.error('BUSOIO release notes:', err);
    renderFailure();
  });
})();
