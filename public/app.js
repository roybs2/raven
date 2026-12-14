// Raven dashboard. Plain JS, no build step. Every action calls the same /api ops agents use.

const $app = document.getElementById('app');
const state = { project: localStorage.getItem('raven.project') || '', projects: [], sendMode: '' };

// ---------- helpers ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...shown(kids));
  return el;
}
// Leaves out null and false, which the browser's own append / replaceChildren would print as text.
function shown(kids) { return kids.flat(Infinity).filter((k) => k != null && k !== false).map((k) => (k instanceof Node ? k : String(k))); }
function fill(el, ...kids) { el.replaceChildren(...shown(kids)); }
async function api(op, input = {}) {
  const res = await fetch(`/api/${op}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-raven': '1' }, body: JSON.stringify(input) });
  const body = await res.json().catch(() => ({ ok: false, error: res.statusText }));
  if (res.status === 401) { location.reload(); throw new Error('signed out'); }
  if (!body.ok) throw new Error(body.error || 'request failed');
  return body.result;
}
function toast(msg, err = false) {
  const t = h('div', { class: `toast${err ? ' err' : ''}` }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), err ? 6000 : 2500);
}
const act = (fn) => async (e) => {
  const btn = e?.currentTarget;
  if (btn) btn.disabled = true;
  try { await fn(e); } catch (err) { toast(err.message, true); } finally { if (btn) btn.disabled = false; }
};
const pill = (s) => h('span', { class: `pill ${s}` }, s);
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const delayText = (m) => (!m ? 'right away' : m % 1440 === 0 ? `${m / 1440} day${m === 1440 ? '' : 's'} later` : m % 60 === 0 ? `${m / 60} h later` : `${m} min later`);
const tags = (list) => (list || []).map((t) => h('span', { class: 'tag' }, t));
const go = (path) => { location.hash = path; };
const field = (label, input) => h('label', { class: 'f' }, h('span', {}, label), input);
const splitList = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
function confirmDo(msg, fn) { return act(async (e) => { if (confirm(msg)) await fn(e); }); }

// ---------- shell ----------
const NAV = [['', 'Overview'], ['contacts', 'Contacts'], ['emails', 'Emails'], ['campaigns', 'Campaigns'], ['triggers', 'Triggers'], ['log', 'Send log'], ['companies', 'Companies'], ['settings', 'Settings']];

function shell(active, content) {
  const sel = h('select', { onchange: (e) => { state.project = e.target.value; localStorage.setItem('raven.project', state.project); route(); } },
    state.projects.map((p) => h('option', { value: p.slug, selected: p.slug === state.project }, p.name)));
  $app.replaceChildren(h('div', { class: 'shell' },
    h('nav', { class: 'side' },
      h('div', { class: 'brand' }, '🐦‍⬛ Raven'),
      state.projects.length ? sel : null,
      NAV.map(([path, label]) => h('a', { href: `#/${path}`, class: active === path ? 'on' : '' }, label)),
      h('div', { class: 'foot' }, `Sending: ${state.sendMode === 'resend' ? 'live (Resend)' : 'log only'}`, h('form', { method: 'post', action: '/logout' }, h('button', { class: 'small', style: 'margin-top:8px' }, 'Sign out')))),
    h('main', {}, content)));
}

// ---------- pages ----------
async function overview() {
  if (!state.project) return welcome();
  const [s, campaigns] = await Promise.all([api('stats', { project: state.project, days: 30 }), api('list_campaigns', { project: state.project })]);
  const m = s.messages || {};
  const tile = (n, l) => h('div', { class: 'tile' }, h('div', { class: 'n' }, n ?? 0), h('div', { class: 'l' }, l));
  const rate = (a, b) => (b ? `${Math.round((100 * (a || 0)) / b)}%` : '–');
  const all = await Promise.all(state.projects.map((p) => api('stats', { project: p.slug, days: 30 }).then((st) => ({ p, st }))));
  const switchTo = (slug) => () => { state.project = slug; localStorage.setItem('raven.project', slug); route(); };
  return h('div', {},
    h('h1', {}, 'All companies', h('span', { class: 'muted small' }, 'last 30 days')),
    h('table', { style: 'margin-bottom:24px' },
      h('tr', {}, ['Company', 'Subscribed', 'Running campaigns', 'Sent', 'Opened', 'Clicked', 'Bounced', 'Held'].map((x) => h('th', {}, x))),
      all.map(({ p, st }) => h('tr', { style: p.slug === state.project ? 'font-weight:600' : '' },
        h('td', {}, h('a', { href: '#/', onclick: (e) => { e.preventDefault(); switchTo(p.slug)(); } }, p.name)),
        h('td', { class: 'num' }, st.contacts.subscribed || 0),
        h('td', { class: 'num' }, (st.campaigns.active || 0) + (st.campaigns.scheduled || 0) + (st.campaigns.sending || 0)),
        h('td', { class: 'num' }, st.messages.sent || 0), h('td', { class: 'num' }, rate(st.messages.opened, st.messages.sent)),
        h('td', { class: 'num' }, rate(st.messages.clicked, st.messages.sent)), h('td', { class: 'num' }, st.messages.bounced || 0),
        h('td', { class: 'num' }, st.messages.held ? h('span', { class: 'warn' }, st.messages.held) : 0)))),
    h('h1', {}, s.project === state.project ? (state.projects.find((p) => p.slug === state.project)?.name || '') : '', h('span', { class: 'muted small' }, 'last 30 days')),
    h('div', { class: 'tiles' },
      tile(s.contacts.subscribed, 'subscribed contacts'), tile(m.sent, 'emails sent'), tile(rate(m.opened, m.sent), 'opened'), tile(rate(m.clicked, m.sent), 'clicked'),
      tile(m.bounced, 'bounced'), tile(m.held, 'held (missing vars)'), tile(m.queued, 'queued'), tile(s.contacts.unsubscribed, 'unsubscribed')),
    h('h2', {}, 'Campaigns'),
    campaignTable(campaigns),
    h('h2', {}, 'Events'),
    s.events.length ? h('table', {}, h('tr', {}, h('th', {}, 'Event'), h('th', {}, 'Count')), s.events.map((e) => h('tr', {}, h('td', {}, e.name), h('td', { class: 'num' }, e.n))))
      : h('p', { class: 'muted' }, 'No events yet. Apps send them with track_event.'));
}

function campaignTable(list) {
  if (!list.length) return h('p', { class: 'muted' }, 'No campaigns yet.');
  return h('table', {},
    h('tr', {}, ['Name', 'Kind', 'Status', 'Steps', 'In progress', 'Sent', 'Opened', 'Clicked', 'Held'].map((x) => h('th', {}, x))),
    list.map((c) => h('tr', {},
      h('td', {}, h('a', { href: `#/campaign/${c.id}` }, c.name)), h('td', {}, c.kind), h('td', {}, pill(c.status)), h('td', { class: 'num' }, c.steps.length),
      h('td', { class: 'num' }, c.enrollments.active || 0), h('td', { class: 'num' }, c.messages.sent || 0), h('td', { class: 'num' }, c.messages.opened || 0),
      h('td', { class: 'num' }, c.messages.clicked || 0), h('td', { class: 'num' }, c.messages.held ? h('span', { class: 'warn' }, c.messages.held) : 0))));
}

async function contacts(params) {
  const filter = { project: state.project, search: params.get('q') || undefined, tag: params.get('tag') || undefined, status: params.get('status') || undefined, limit: 100 };
  const { total, contacts: list } = await api('list_contacts', filter);
  const qInput = h('input', { placeholder: 'Search email or name', value: filter.search || '' });
  const tagInput = h('input', { placeholder: 'Tag', value: filter.tag || '', style: 'width:120px' });
  const status = h('select', {}, ['', 'subscribed', 'unsubscribed', 'bounced', 'complained'].map((s) => h('option', { value: s, selected: s === (filter.status || '') }, s || 'Any status')));
  const apply = () => go(`/contacts?${new URLSearchParams(Object.entries({ q: qInput.value, tag: tagInput.value, status: status.value }).filter(([, v]) => v))}`);
  return h('div', {},
    h('h1', {}, 'Contacts', h('span', { class: 'muted small' }, `${total} total`), h('span', { class: 'grow' }), h('button', { class: 'primary', onclick: () => contactDialog() }, 'Add contact')),
    h('div', { class: 'row', style: 'margin-bottom:12px' }, qInput, tagInput, status, h('button', { onclick: apply }, 'Filter')),
    h('table', {}, h('tr', {}, ['Email', 'Name', 'Tags', 'Status', 'Added'].map((x) => h('th', {}, x))),
      list.map((c) => h('tr', {}, h('td', {}, h('a', { href: `#/contact/${encodeURIComponent(c.email)}` }, c.email)), h('td', {}, c.name), h('td', {}, tags(c.tags)), h('td', {}, pill(c.status)), h('td', { class: 'small muted' }, when(c.created_at))))));
}

function contactDialog(existing) {
  const email = h('input', { value: existing?.email || '', disabled: !!existing });
  const name = h('input', { value: existing?.name || '' });
  const tagsIn = h('input', { value: (existing?.tags || []).join(', '), placeholder: 'newsletter, customer' });
  const varsIn = h('textarea', { style: 'min-height:120px' }, JSON.stringify(existing?.vars || {}, null, 2));
  const dlg = h('dialog', {}, h('h2', {}, existing ? 'Edit contact' : 'Add contact'),
    field('Email', email), field('Name', name), field('Tags (comma separated)', tagsIn), field('Vars (JSON), usable as {{key}}', varsIn),
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: act(async () => {
      const vars = JSON.parse(varsIn.value || '{}');
      if (existing) for (const k of Object.keys(existing.vars)) if (!(k in vars)) vars[k] = null;
      const newTags = splitList(tagsIn.value);
      await api('save_contact', { project: state.project, email: email.value, name: name.value, vars, tags: newTags, remove_tags: (existing?.tags || []).filter((t) => !newTags.includes(t)) });
      dlg.close(); dlg.remove(); toast('Saved'); route();
    }) }, 'Save'), h('button', { onclick: () => { dlg.close(); dlg.remove(); } }, 'Cancel')));
  document.body.append(dlg);
  dlg.showModal();
}

async function contactPage(email) {
  const c = await api('get_contact', { project: state.project, email });
  return h('div', {},
    h('h1', {}, c.email, pill(c.status), h('span', { class: 'grow' }),
      h('button', { onclick: () => contactDialog(c) }, 'Edit'),
      c.status === 'subscribed'
        ? h('button', { class: 'danger', onclick: confirmDo('Unsubscribe this contact? All their campaigns stop.', async () => { await api('set_contact_status', { project: state.project, email, status: 'unsubscribed' }); route(); }) }, 'Unsubscribe')
        : h('button', { onclick: act(async () => { await api('set_contact_status', { project: state.project, email, status: 'subscribed' }); route(); }) }, 'Resubscribe'),
      h('button', { class: 'danger', onclick: confirmDo('Delete this contact and all their history?', async () => { await api('delete_contact', { project: state.project, email }); go('/contacts'); }) }, 'Delete')),
    h('div', { class: 'card' }, h('div', {}, h('b', {}, c.name || '(no name)'), ' ', tags(c.tags)), h('pre', {}, JSON.stringify(c.vars, null, 2))),
    h('h2', {}, 'Campaigns'),
    c.enrollments.length ? h('table', {}, h('tr', {}, ['Campaign', 'Status', 'Step', 'Next', 'Note'].map((x) => h('th', {}, x))),
      c.enrollments.map((e) => h('tr', {}, h('td', {}, h('a', { href: `#/campaign/${e.campaign_id}` }, e.campaign)), h('td', {}, pill(e.status)), h('td', { class: 'num' }, e.step_index), h('td', { class: 'small' }, when(e.next_run_at)), h('td', { class: 'small warn' }, e.note))))
      : h('p', { class: 'muted' }, 'Not in any campaign.'),
    h('h2', {}, 'Emails'), messageTable(c.messages.map((m) => ({ ...m, to_email: c.email }))),
    h('h2', {}, 'Events'),
    c.events.length ? h('table', {}, c.events.map((e) => h('tr', {}, h('td', {}, e.name), h('td', { class: 'small muted' }, JSON.stringify(e.data)), h('td', { class: 'small muted' }, when(e.created_at))))) : h('p', { class: 'muted' }, 'No events.'));
}

async function emails() {
  const list = await api('list_emails', { project: state.project });
  return h('div', {},
    h('h1', {}, 'Emails', h('span', { class: 'grow' }), h('button', { class: 'primary', onclick: () => go('/email/new') }, 'New email')),
    list.length ? h('table', {}, h('tr', {}, ['Name', 'Subject', 'Format', 'Updated'].map((x) => h('th', {}, x))),
      list.map((e) => h('tr', {}, h('td', {}, h('a', { href: `#/email/${e.id}` }, e.name)), h('td', {}, e.subject), h('td', {}, e.format), h('td', { class: 'small muted' }, when(e.updated_at)))))
      : h('p', { class: 'muted' }, 'No emails yet.'));
}

async function emailEditor(id) {
  const isNew = id === 'new';
  const e = isNew ? { name: '', subject: '', format: 'text', body: '', attachments: [], used_by: [] } : await api('get_email', { email_id: Number(id) });
  if (!isNew) followProject(e.project_id);
  const files = await api('list_files', { project: state.project });
  const name = h('input', { value: e.name, placeholder: 'e.g. Welcome 1' });
  const subject = h('input', { value: e.subject, placeholder: 'Welcome, {{first_name | there}}' });
  const format = h('select', {}, [['text', 'Plain text'], ['markdown', 'Markdown'], ['html', 'HTML (visual editor)']].map(([v, l]) => h('option', { value: v, selected: v === e.format }, l)));
  const source = h('textarea', { spellcheck: 'false' }, e.body);
  const visual = h('div', { class: 'visual', contenteditable: 'true', html: e.format === 'html' ? e.body : '' });
  let showSource = false;
  let attachments = [...e.attachments];

  const getBody = () => (format.value === 'html' && !showSource ? visual.innerHTML : source.value);
  const cmd = (c, v) => () => { visual.focus(); document.execCommand(c, false, v); schedulePreview(); };
  const toolbar = h('div', { class: 'toolbar' },
    h('button', { title: 'Bold', onclick: cmd('bold') }, h('b', {}, 'B')), h('button', { title: 'Italic', onclick: cmd('italic') }, h('i', {}, 'I')),
    h('button', { onclick: cmd('formatBlock', 'H2') }, 'H2'), h('button', { onclick: cmd('formatBlock', 'P') }, '¶'),
    h('button', { onclick: cmd('insertUnorderedList') }, '• List'), h('button', { onclick: cmd('insertOrderedList') }, '1. List'),
    h('button', { onclick: () => { const u = prompt('Link URL'); if (u) cmd('createLink', u)(); } }, 'Link'),
    h('button', { onclick: () => { const u = prompt('Button link URL'); const t = u && prompt('Button text'); if (u && t) cmd('insertHTML', `<p><a href="${u}" style="display:inline-block;background:#1f2328;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">${t}</a></p>`)(); } }, 'Button'),
    h('button', { onclick: () => { const u = prompt('Image URL (upload under Files to get one)'); if (u) cmd('insertImage', u)(); } }, 'Image'),
    h('button', { onclick: cmd('removeFormat') }, 'Clear'),
    h('span', { class: 'grow' }),
    h('button', { onclick: () => { toggleSource(); } }, '</> Source'));
  const varSel = h('select', { onchange: (ev) => { const v = ev.target.value; ev.target.value = ''; if (!v) return; const tag = `{{${v}}}`; if (format.value === 'html' && !showSource) cmd('insertText', tag)(); else { source.setRangeText(tag, source.selectionStart, source.selectionEnd, 'end'); source.focus(); schedulePreview(); } } },
    h('option', { value: '' }, 'Insert variable…'), ['first_name', 'first_name | there', 'name', 'email', 'unsubscribe_url', 'channel', 'guide_url'].map((v) => h('option', { value: v }, `{{${v}}}`)));

  const bodyWrap = h('div');
  function layoutBody() {
    if (format.value === 'html' && !showSource) bodyWrap.replaceChildren(toolbar, visual);
    else if (format.value === 'html') bodyWrap.replaceChildren(toolbar, source);
    else bodyWrap.replaceChildren(source);
  }
  function toggleSource() {
    if (showSource) visual.innerHTML = source.value; else source.value = visual.innerHTML;
    showSource = !showSource; layoutBody();
  }
  format.addEventListener('change', () => {
    if (format.value === 'html') { visual.innerHTML = source.value.includes('<') ? source.value : source.value.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join(''); showSource = false; }
    else if (visual.innerHTML && bodyWrap.contains(visual)) source.value = visual.innerHTML;
    layoutBody(); schedulePreview();
  });
  layoutBody();

  // attachments
  const attachList = h('div');
  function drawAttachments() {
    attachList.replaceChildren(...attachments.map((a, i) => {
      const f = files.find((x) => x.id === a.file_id);
      return h('div', { class: 'row small' }, f ? h('a', { href: f.url, target: '_blank' }, f.filename) : `file ${a.file_id}`,
        h('select', { onchange: (ev) => { attachments[i].as = ev.target.value; } }, ['attachment', 'link'].map((v) => h('option', { value: v, selected: a.as === v }, v === 'link' ? 'as download link' : 'as attachment'))),
        h('button', { onclick: () => { attachments.splice(i, 1); drawAttachments(); } }, 'Remove'));
    }));
  }
  drawAttachments();
  const fileSel = h('select', {}, h('option', { value: '' }, 'Attach an uploaded file…'), files.map((f) => h('option', { value: f.id }, f.filename)));
  fileSel.addEventListener('change', () => { if (fileSel.value) { attachments.push({ file_id: Number(fileSel.value), as: 'attachment' }); fileSel.value = ''; drawAttachments(); } });
  const upload = h('input', { type: 'file', onchange: act(async (ev) => {
    const file = ev.target.files[0]; if (!file) return;
    const b64 = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.readAsDataURL(file); });
    const f = await api('upload_file', { project: state.project, filename: file.name, content_type: file.type, content_base64: b64 });
    files.unshift(f); attachments.push({ file_id: f.id, as: 'attachment' }); drawAttachments();
    fileSel.append(h('option', { value: f.id }, f.filename)); toast(`Uploaded. Public link: ${f.url}`);
  }) });

  // preview
  const frame = h('iframe', { class: 'preview', sandbox: '' });
  const previewAs = h('input', { placeholder: 'Preview as contact email (optional)', style: 'flex:1' });
  const previewInfo = h('div', { class: 'small' });
  let timer;
  function schedulePreview() { clearTimeout(timer); timer = setTimeout(doPreview, 350); }
  async function doPreview() {
    try {
      const p = await api('preview_email', { project: state.project, subject: subject.value, format: format.value, body: getBody(), contact_email: previewAs.value || undefined });
      frame.srcdoc = p.html;
      previewInfo.replaceChildren(h('b', {}, p.subject || '(no subject)'), p.missing_vars.length ? h('div', { class: 'warn' }, `Would be held: missing ${p.missing_vars.join(', ')}. Add a fallback like {{${p.missing_vars[0]} | …}} or make sure contacts have it.`) : h('div', { class: 'muted' }, 'All variables filled.'));
    } catch (err) { previewInfo.replaceChildren(h('span', { class: 'bad' }, err.message)); }
  }
  for (const el of [subject, source, visual, previewAs]) el.addEventListener('input', schedulePreview);
  doPreview();

  const save = act(async () => {
    const input = { name: name.value || subject.value || 'Untitled', subject: subject.value, format: format.value, body: getBody(), attachments };
    if (isNew) { const created = await api('create_email', { project: state.project, ...input }); toast('Created'); go(`/email/${created.id}`); }
    else { await api('update_email', { email_id: e.id, ...input }); toast('Saved'); }
  });
  const testTo = h('input', { placeholder: 'test@address', style: 'width:200px' });
  return h('div', {},
    h('h1', {}, h('a', { href: '#/emails' }, 'Emails'), h('span', { class: 'muted' }, '›'), isNew ? 'New email' : e.name, h('span', { class: 'grow' }),
      !isNew && h('button', { class: 'danger', onclick: confirmDo('Delete this email?', async () => { await api('delete_email', { email_id: e.id }); go('/emails'); }) }, 'Delete'),
      h('button', { class: 'primary', onclick: save }, 'Save')),
    e.used_by?.length ? h('p', { class: 'small muted' }, 'Used by: ', e.used_by.map((c) => h('a', { href: `#/campaign/${c.id}`, style: 'margin-right:8px' }, c.name))) : null,
    h('div', { class: 'editor-grid' },
      h('div', {},
        h('div', { class: 'row' }, h('div', { class: 'grow' }, field('Name', name)), field('Format', format)),
        field('Subject', subject),
        h('div', { class: 'row', style: 'margin-bottom:6px' }, varSel, h('span', { class: 'small muted' }, 'Add a fallback with {{var | default}}. Without one, a missing var holds the email.')),
        bodyWrap,
        h('h2', {}, 'Files'), attachList, h('div', { class: 'row', style: 'margin-top:8px' }, fileSel, upload)),
      h('div', {},
        h('div', { class: 'row', style: 'margin-bottom:8px' }, previewAs, h('button', { onclick: doPreview }, 'Refresh')),
        previewInfo, frame,
        !isNew && h('div', { class: 'row', style: 'margin-top:10px' }, testTo, h('button', { onclick: act(async () => {
          await save();
          const r = await api('send_test', { email_id: e.id, to: testTo.value, contact_email: previewAs.value || undefined });
          toast(r.message.status === 'sent' ? `Test sent to ${r.message.to_email}` : `Test ${r.message.status}: ${r.message.error || ''}`, r.message.status !== 'sent');
        }) }, 'Send test')))));
}

async function campaigns() {
  const list = await api('list_campaigns', { project: state.project });
  const name = h('input', { placeholder: 'Campaign name' });
  const kind = h('select', {}, h('option', { value: 'sequence' }, 'Sequence (welcome, onboarding)'), h('option', { value: 'broadcast' }, 'Broadcast (newsletter, announcement)'));
  return h('div', {},
    h('h1', {}, 'Campaigns'),
    h('div', { class: 'card row' }, name, kind, h('button', { class: 'primary', onclick: act(async () => {
      const c = await api('create_campaign', { project: state.project, name: name.value || 'Untitled', kind: kind.value });
      go(`/campaign/${c.id}`);
    }) }, 'Create')),
    campaignTable(list));
}

// Pages for one campaign or email follow that item's company, whatever was selected before.
function followProject(projectId) {
  const p = state.projects.find((x) => x.id === projectId);
  if (p && p.slug !== state.project) { state.project = p.slug; localStorage.setItem('raven.project', p.slug); }
}

async function campaignPage(id) {
  const first = await api('get_campaign', { campaign_id: Number(id) });
  followProject(first.project_id);
  const [c, emailsList, triggers] = [first, ...(await Promise.all([api('list_emails', { project: state.project }), api('list_triggers', { project: state.project })]))];
  const editable = c.kind === 'sequence' || ['draft', 'scheduled'].includes(c.status);
  let steps = c.steps.map((s) => ({
    email_id: s.email_id ?? undefined, delay_minutes: s.delay_minutes, skip_if: s.skip_if, only_if: s.only_if, add_tags: s.add_tags, window: s.window, expire_minutes: s.expire_minutes,
    variants: s.variants?.map((v) => ({ when: v.when, email_id: v.email_id, add_tags: v.add_tags })),
  }));
  const proj = state.projects.find((p) => p.id === c.project_id) || {};
  const senderSel = h('select', { disabled: !editable }, (proj.all_senders || []).map((x) => h('option', { value: x.key, selected: x.key === c.sender }, `${x.key === 'default' ? 'Default' : x.key}: ${x.from}`)));
  const fromOf = () => (proj.all_senders || []).find((x) => x.key === senderSel.value)?.from || c.from;
  const stepsBox = h('div', { class: 'steps' });
  const emailOpts = (sel) => emailsList.map((e) => h('option', { value: e.id, selected: e.id === sel }, `${e.name} — ${e.subject}`));
  const csv = (list) => (list || []).join(', ');
  // Tag-based condition editor. Keeps parts the form has no field for (vars conditions).
  function condEditor(get, set) {
    const cur = () => get() || {};
    const mk = (key, ph) => h('input', { value: csv(cur()[key]), placeholder: ph, style: 'width:140px', disabled: !editable, oninput: (ev) => {
      const next = { ...cur(), [key]: splitList(ev.target.value) };
      if (!next[key].length) delete next[key];
      set(Object.keys(next).length ? next : undefined);
    } });
    const extra = cur().vars_equals || cur().vars_set ? h('span', { class: 'small muted', title: JSON.stringify({ vars_equals: cur().vars_equals, vars_set: cur().vars_set }) }, '+ var rules') : null;
    return h('span', { class: 'row' }, mk('tags_any', 'any of tags'), mk('tags_all', 'all of tags'), mk('exclude_tags', 'none of tags'), extra);
  }
  function rulesBox(s) {
    const v = s.variants || [];
    const variantRows = h('div', {}, v.map((x, j) => h('div', { class: 'row', style: 'margin:4px 0' },
      h('span', { class: 'small muted' }, `${j + 1}. when`),
      condEditor(() => x.when, (w) => { x.when = w; }),
      h('select', { disabled: !editable, onchange: (ev) => { x.email_id = Number(ev.target.value); } }, emailOpts(x.email_id)),
      h('input', { value: csv(x.add_tags), placeholder: 'add tags when sent', style: 'width:150px', disabled: !editable, oninput: (ev) => { x.add_tags = splitList(ev.target.value); } }),
      editable && h('button', { class: 'small', onclick: () => { s.variants.splice(j, 1); if (!s.variants.length) delete s.variants; drawSteps(); } }, '✕'))));
    const customWin = s.window && s.window !== 'any';
    return h('details', { class: 'rules', open: !!(s.skip_if || s.only_if || v.length || s.add_tags || s.window || s.expire_minutes) },
      h('summary', {}, 'Rules', (s.skip_if || s.only_if || v.length || s.add_tags?.length || s.window || s.expire_minutes) ? ' (set)' : ''),
      h('div', { class: 'row' }, h('span', { class: 'small' }, 'Skip this email if the contact has'), condEditor(() => s.skip_if, (x) => { s.skip_if = x; })),
      h('div', { class: 'row' }, h('span', { class: 'small' }, 'Send only if the contact has'), condEditor(() => s.only_if, (x) => { s.only_if = x; })),
      h('div', { class: 'small muted', style: 'margin-top:6px' }, 'Variants: the first one that matches replaces the email above. Nothing matching = the email above' + (v.length ? '' : ' (add variants to pick by contact)')),
      variantRows,
      editable && h('button', { class: 'small', onclick: () => { (s.variants ||= []).push({ email_id: emailsList[0]?.id }); drawSteps(); } }, '+ Variant'),
      h('div', { class: 'row', style: 'margin-top:6px' },
        h('span', { class: 'small' }, 'When sent, add tags'), h('input', { value: csv(s.add_tags), style: 'width:180px', disabled: !editable, oninput: (ev) => { s.add_tags = splitList(ev.target.value); } }),
        h('span', { class: 'small' }, 'Skip if it cannot go out within (hours)'), h('input', { type: 'number', min: 0, style: 'width:70px', value: s.expire_minutes ? s.expire_minutes / 60 : '', disabled: !editable, oninput: (ev) => { s.expire_minutes = ev.target.value ? Math.round(Number(ev.target.value) * 60) : undefined; } }),
        h('span', { class: 'small' }, 'Hours'), h('select', { disabled: !editable, onchange: (ev) => { s.window = ev.target.value === 'any' ? 'any' : ev.target.value === 'custom' ? s.window : undefined; } },
          [['', 'campaign window'], ['any', 'any hour'], ...(customWin ? [['custom', `custom ${s.window.from}-${s.window.to}`]] : [])].map(([val, l]) => h('option', { value: val, selected: val === (s.window === 'any' ? 'any' : customWin ? 'custom' : '') }, l)))));
  }
  function drawSteps() {
    stepsBox.replaceChildren(...steps.map((s, i) => h('div', { class: 'step' },
      h('div', { class: 'row', style: 'width:100%' },
      h('b', {}, `${i + 1}.`),
      c.kind === 'sequence' ? h('span', { class: 'row' },
        h('input', { type: 'number', min: 0, value: s.delay_minutes / (s.delay_minutes % 1440 === 0 && s.delay_minutes ? 1440 : 60) || 0, style: 'width:70px', disabled: !editable, oninput: (ev) => { const unit = ev.target.nextSibling.value; s.delay_minutes = Number(ev.target.value) * Number(unit); } }),
        h('select', { disabled: !editable, onchange: (ev) => { const n = ev.target.previousSibling; s.delay_minutes = Number(n.value) * Number(ev.target.value); } }, [['60', 'hours'], ['1440', 'days']].map(([v, l]) => h('option', { value: v, selected: (v === '1440') === (s.delay_minutes % 1440 === 0 && s.delay_minutes > 0) }, l))),
        h('span', { class: 'muted small' }, i === 0 ? 'after enrollment' : 'after previous')) : null,
      h('select', { disabled: !editable, onchange: (ev) => { s.email_id = ev.target.value ? Number(ev.target.value) : undefined; }, style: 'flex:1' }, (s.variants?.length ? [h('option', { value: '' }, '(none: skip if no variant matches)')] : []).concat(emailOpts(s.email_id))),
      s.email_id ? h('button', { class: 'small', onclick: act(() => previewDialog(s.email_id, fromOf())) }, 'Preview') : null,
      s.email_id ? h('a', { href: `#/email/${s.email_id}`, class: 'small' }, 'edit') : null,
      editable && c.kind === 'sequence' && h('button', { onclick: () => { steps.splice(i, 1); drawSteps(); } }, '✕')),
      c.kind === 'sequence' ? rulesBox(s) : null)));
    if (!steps.length) stepsBox.append(h('p', { class: 'muted' }, 'No emails yet.'));
  }
  drawSteps();
  const addStep = h('button', { onclick: () => { if (!emailsList.length) return toast('Create an email first', true); steps.push({ email_id: emailsList[0].id, delay_minutes: steps.length ? 1440 : 0 }); drawSteps(); } }, c.kind === 'sequence' ? '+ Add email' : 'Choose email');

  const aud = c.audience || {};
  const anyIn = h('input', { value: (aud.tags_any || []).join(', '), placeholder: 'newsletter' });
  const allIn = h('input', { value: (aud.tags_all || []).join(', ') });
  const exIn = h('input', { value: (aud.exclude_tags || []).join(', ') });
  const sched = h('input', { type: 'datetime-local', value: c.scheduled_at ? new Date(new Date(c.scheduled_at).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '' });

  // Sequence settings: send window, minimum gap, exit and max age.
  const w = c.window || {};
  const winOn = h('input', { type: 'checkbox', checked: !!c.window, disabled: !editable });
  const winFrom = h('input', { type: 'time', value: w.from || '09:00', disabled: !editable });
  const winTo = h('input', { type: 'time', value: w.to || '17:00', disabled: !editable });
  const winTz = h('input', { value: w.timezone || 'UTC', placeholder: 'America/New_York, UTC or contact', style: 'width:200px', disabled: !editable });
  const winDays = h('input', { value: csv(w.days), placeholder: 'mon, tue (empty = every day)', style: 'width:200px', disabled: !editable });
  const gapH = h('input', { type: 'number', min: 0, step: 'any', value: c.min_gap_minutes ? c.min_gap_minutes / 60 : '', style: 'width:80px', disabled: !editable });
  const exitAny = h('input', { value: csv(c.exit_if?.tags_any), placeholder: 'customer, internal', disabled: !editable });
  const maxAge = h('input', { type: 'number', min: 0, value: c.max_age_days || '', style: 'width:80px', disabled: !editable });
  const settingsCard = c.kind === 'sequence' ? h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Sending rules'),
    h('p', { class: 'small muted' }, 'Apply to every email of this sequence. Checked at the moment each email is due.'),
    h('div', { class: 'row' }, h('label', { class: 'row small' }, winOn, 'Only send between'), winFrom, 'and', winTo, h('span', { class: 'small' }, 'time zone'), winTz, winDays),
    h('div', { class: 'row', style: 'margin-top:8px' }, h('label', { class: 'row small' }, 'At least', gapH, 'hours between two emails to the same person'),
      h('label', { class: 'row small' }, 'Stop after', maxAge, 'days since enrollment (empty = never)')),
    h('div', { style: 'margin-top:8px' }, field('Stop sending when the contact has any of these tags', exitAny))) : null;
  const sample = { email: h('input', { placeholder: 'contact email (optional)', style: 'width:220px' }), tags: h('input', { placeholder: 'sample tags, comma separated', style: 'width:220px' }), out: h('div', { class: 'small' }) };
  const sampleCard = c.kind === 'sequence' ? h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Preview for a sample contact'),
    h('div', { class: 'row' }, sample.email, sample.tags, h('button', { onclick: act(async () => {
      const p = await api('preview_campaign', { campaign_id: c.id, contact_email: sample.email.value || undefined, tags: splitList(sample.tags.value) });
      fill(sample.out,
        p.would_exit_immediately ? h('p', { class: 'warn' }, 'This contact matches "stop sending when": nothing would go out.') : null,
        h('table', {}, h('tr', {}, ['Step', 'What happens', 'Subject'].map((x) => h('th', {}, x))), p.steps.map((st, i) => h('tr', {},
          h('td', {}, i + 1),
          h('td', {}, st.action === 'skip' ? h('span', { class: 'muted' }, `skipped (${st.reason})`) : `sends ${st.email_name}${st.variant === 'default' ? '' : ` (variant ${st.variant})`}${st.would_hold ? `, held: missing ${st.missing_vars.join(', ')}` : ''}${st.adds_tags?.length ? `, adds tags ${st.adds_tags.join(', ')}` : ''}`),
          h('td', {}, st.subject || '')))));
    }) }, 'Show')), sample.out) : null;

  const save = act(async () => {
    const input = { campaign_id: c.id, steps: c.kind === 'broadcast' ? steps.slice(0, 1) : steps, sender: senderSel.value };
    if (c.kind === 'sequence') {
      input.window = winOn.checked ? { from: winFrom.value, to: winTo.value, timezone: winTz.value || 'UTC', days: splitList(winDays.value).length ? splitList(winDays.value) : undefined } : null;
      input.min_gap_minutes = gapH.value ? Math.round(Number(gapH.value) * 60) : null;
      input.max_age_days = maxAge.value ? Number(maxAge.value) : null;
      input.exit_if = splitList(exitAny.value).length ? { ...(c.exit_if || {}), tags_any: splitList(exitAny.value) } : (c.exit_if && (c.exit_if.tags_all || c.exit_if.exclude_tags || c.exit_if.vars_equals || c.exit_if.vars_set) ? { ...c.exit_if, tags_any: undefined } : null);
    }
    if (c.kind === 'broadcast') { input.audience = { tags_any: splitList(anyIn.value), tags_all: splitList(allIn.value), exclude_tags: splitList(exIn.value) }; input.scheduled_at = sched.value ? new Date(sched.value).toISOString() : null; }
    await api('update_campaign', input); toast('Saved'); route();
  });

  const actions = [];
  if (c.kind === 'sequence') {
    if (['draft', 'paused'].includes(c.status)) actions.push(h('button', { class: 'primary', onclick: confirmDo(`Start sending "${c.name}"? Contacts already enrolled get their due emails right away.`, async () => { await api('activate_campaign', { campaign_id: c.id }); route(); }) }, c.status === 'draft' ? 'Approve & start' : 'Resume'));
    if (c.status === 'active') actions.push(h('button', { onclick: act(async () => { await api('pause_campaign', { campaign_id: c.id }); route(); }) }, 'Pause'));
  } else {
    if (c.status === 'draft') actions.push(h('button', { class: 'primary', onclick: confirmDo(`Send "${c.name}" to ${c.audience_size} contacts${sched.value ? ' at the scheduled time' : ' now'}?`, async () => { await api('activate_campaign', { campaign_id: c.id }); route(); }) }, sched.value ? 'Approve & schedule' : 'Approve & send'));
    if (['scheduled', 'sending'].includes(c.status)) actions.push(h('button', { onclick: act(async () => { await api('pause_campaign', { campaign_id: c.id }); route(); }) }, c.status === 'scheduled' ? 'Unschedule' : 'Pause'));
    if (c.status === 'paused') actions.push(h('button', { class: 'primary', onclick: act(async () => { await api('activate_campaign', { campaign_id: c.id }); route(); }) }, 'Resume'));
  }
  if (c.status !== 'archived') actions.push(h('button', { class: 'danger', onclick: confirmDo('Archive? This ends every enrollment and turns its triggers off.', async () => { await api('archive_campaign', { campaign_id: c.id }); go('/campaigns'); }) }, 'Archive'));

  const m = c.messages;
  const enrollIn = h('input', { placeholder: 'emails, comma separated', style: 'flex:1' });
  const enrollTag = h('input', { placeholder: 'or everyone tagged…', style: 'width:180px' });
  const myTriggers = triggers.filter((t) => t.campaign_id === c.id);
  return h('div', {},
    h('h1', {}, h('a', { href: '#/campaigns' }, 'Campaigns'), h('span', { class: 'muted' }, '›'), c.name, pill(c.status), h('span', { class: 'muted small' }, c.kind), h('span', { class: 'grow' }), actions),
    c.approved_by ? h('p', { class: 'small muted' }, `Approved by ${c.approved_by}, ${when(c.approved_at)}`) : null,
    h('div', { class: 'tiles' },
      ...[['active', c.enrollments.active], ['done', c.enrollments.done], ['held', c.enrollments.held], ['sent', m.sent], ['delivered', m.delivered], ['opened', m.opened], ['clicked', m.clicked], ['bounced', m.bounced]]
        .map(([l, n]) => h('div', { class: 'tile' }, h('div', { class: 'n' }, n || 0), h('div', { class: 'l' }, l)))),
    h('div', { class: 'card' },
      field('Send from', senderSel),
      h('div', { class: 'row' }, h('h2', { style: 'margin:0' }, c.kind === 'sequence' ? 'Emails in order' : 'Email'), h('span', { class: 'grow' }), editable && (c.kind === 'sequence' || !steps.length) && addStep),
      stepsBox,
      c.kind === 'broadcast' ? h('div', {}, h('h2', {}, `Audience (${c.audience_size} subscribed contacts now)`),
        h('div', { class: 'row' }, h('div', { class: 'grow' }, field('Has any of these tags', anyIn)), h('div', { class: 'grow' }, field('Has all of these tags', allIn)), h('div', { class: 'grow' }, field('Exclude tags', exIn))),
        field('Send at (empty = when approved)', sched)) : null,
      editable && h('button', { class: 'primary', onclick: save }, 'Save changes')),
    settingsCard,
    sampleCard,
    c.kind === 'sequence' ? h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'How people get in'),
      myTriggers.length ? h('ul', {}, myTriggers.map((t) => h('li', {}, 'When event ', h('code', {}, t.event), ` happens → ${t.action}`, t.enabled ? '' : ' (off)'))) : h('p', { class: 'muted' }, 'No triggers. Add one under Triggers, or enroll people by hand:'),
      h('div', { class: 'row' }, enrollIn, enrollTag, h('button', { onclick: act(async () => {
        const r = await api('enroll', { campaign_id: c.id, emails: splitList(enrollIn.value), audience: enrollTag.value ? { tags_any: [enrollTag.value] } : undefined });
        toast(`Enrolled ${r.enrolled}, already in ${r.already}, unsubscribed ${r.unsubscribed}`); route();
      }) }, 'Enroll'))) : null,
    h('h2', {}, 'Recent sends'),
    messageTable((await api('list_messages', { project: state.project, campaign_id: c.id, limit: 50 })).messages));
}

function messageTable(list) {
  if (!list.length) return h('p', { class: 'muted' }, 'Nothing sent yet.');
  return h('table', {}, h('tr', {}, ['To', 'Subject', 'Status', 'When', ''].map((x) => h('th', {}, x))),
    list.map((m) => h('tr', {},
      h('td', {}, m.to_email, m.is_test ? h('span', { class: 'pill', style: 'margin-left:6px' }, 'test') : null),
      h('td', {}, m.subject, m.error ? h('div', { class: `small ${m.status === 'held' ? 'warn' : 'bad'}` }, m.error) : null),
      h('td', {}, pill(m.status)), h('td', { class: 'small muted' }, when(m.sent_at || m.created_at)),
      h('td', {}, h('button', { class: 'small', onclick: act(() => showMessage(m.id)) }, 'View'),
        m.status === 'failed' && h('button', { class: 'small', onclick: act(async () => { await api('retry_message', { message_id: m.id }); toast('Queued again'); route(); }) }, 'Retry')))));
}

// Shows an email the way a contact would get it. Steps are previewed as saved.
async function previewDialog(emailId, from) {
  const asContact = h('input', { placeholder: 'Preview as contact email (optional)', style: 'flex:1' });
  const info = h('div', { class: 'small' });
  const frame = h('iframe', { class: 'preview', sandbox: '' });
  const textView = h('pre', { style: 'display:none;max-height:520px' });
  let showText = false;
  const toggle = h('button', { onclick: () => { showText = !showText; frame.style.display = showText ? 'none' : ''; textView.style.display = showText ? '' : 'none'; toggle.textContent = showText ? 'HTML version' : 'Plain-text version'; } }, 'Plain-text version');
  async function load() {
    const p = await api('preview_email', { email_id: emailId, contact_email: asContact.value || undefined });
    frame.srcdoc = p.html; textView.textContent = p.text;
    fill(info, from ? h('div', {}, h('span', { class: 'muted' }, 'From: '), from) : null, h('div', {}, h('span', { class: 'muted' }, 'Subject: '), h('b', {}, p.subject)),
      p.missing_vars.length ? h('div', { class: 'warn' }, `Held for contacts missing: ${p.missing_vars.join(', ')}`) : h('div', { class: 'muted' }, 'All variables filled.'));
  }
  const dlg = h('dialog', { style: 'width:min(760px,95vw)' },
    h('div', { class: 'row', style: 'margin-bottom:8px' }, asContact, h('button', { onclick: act(load) }, 'Refresh'), toggle, h('a', { href: `#/email/${emailId}`, class: 'btn', onclick: () => { dlg.close(); dlg.remove(); } }, 'Edit'), h('button', { onclick: () => { dlg.close(); dlg.remove(); } }, 'Close')),
    info, frame, textView);
  document.body.append(dlg);
  dlg.showModal();
  await load();
}

async function showMessage(id) {
  const m = await api('get_message', { message_id: id });
  const dlg = h('dialog', { style: 'width:min(760px,95vw)' }, h('div', { class: 'row' }, h('b', { class: 'grow' }, m.subject), h('button', { onclick: () => { dlg.close(); dlg.remove(); } }, 'Close')),
    h('p', { class: 'small muted' }, `${m.from_addr ? `From ${m.from_addr} · ` : ''}To ${m.to_email} · ${m.status}${m.provider_id ? ` · ${m.provider_id}` : ''}`),
    h('iframe', { class: 'preview', sandbox: '', srcdoc: m.html }));
  document.body.append(dlg);
  dlg.showModal();
}

async function triggersPage() {
  const [list, camps] = await Promise.all([api('list_triggers', { project: state.project }), api('list_campaigns', { project: state.project })]);
  const seqs = camps.filter((c) => c.kind === 'sequence');
  const event = h('input', { placeholder: 'event, e.g. signup' });
  const action = h('select', {}, [['enroll', 'add to sequence'], ['unenroll', 'remove from sequence'], ['tag', 'add tag'], ['untag', 'remove tag']].map(([v, l]) => h('option', { value: v }, l)));
  const camp = h('select', {}, seqs.map((c) => h('option', { value: c.id }, c.name)));
  const tag = h('input', { placeholder: 'tag', style: 'width:140px' });
  const sync = () => { const isTag = action.value.includes('tag'); camp.style.display = isTag ? 'none' : ''; tag.style.display = isTag ? '' : 'none'; };
  action.addEventListener('change', sync); sync();
  return h('div', {},
    h('h1', {}, 'Triggers'),
    h('p', { class: 'muted' }, 'Apps send events (', h('code', {}, 'track_event'), '). A trigger says what an event does.'),
    h('div', { class: 'card row' }, 'When', event, 'happens:', action, camp, tag, h('button', { class: 'primary', onclick: act(async () => {
      await api('create_trigger', { project: state.project, event: event.value, action: action.value, campaign_id: action.value.includes('tag') ? undefined : Number(camp.value), tag: action.value.includes('tag') ? tag.value : undefined });
      toast('Trigger added'); route();
    }) }, 'Add')),
    list.length ? h('table', {}, h('tr', {}, ['Event', 'Does', 'On', ''].map((x) => h('th', {}, x))),
      list.map((t) => h('tr', {}, h('td', {}, h('code', {}, t.event)),
        h('td', {}, t.action === 'enroll' ? 'add to ' : t.action === 'unenroll' ? 'remove from ' : t.action === 'tag' ? 'add tag ' : 'remove tag ', t.campaign_id ? h('a', { href: `#/campaign/${t.campaign_id}` }, t.campaign_name) : h('span', { class: 'tag' }, t.tag)),
        h('td', {}, h('input', { type: 'checkbox', checked: !!t.enabled, onchange: act(async (ev) => { await api('set_trigger_enabled', { trigger_id: t.id, enabled: ev.target.checked }); }) })),
        h('td', {}, h('button', { class: 'small danger', onclick: confirmDo('Delete trigger?', async () => { await api('delete_trigger', { trigger_id: t.id }); route(); }) }, 'Delete')))))
      : h('p', { class: 'muted' }, 'No triggers yet.'));
}

async function logPage(params) {
  const status = params.get('status') || '';
  const { total, messages } = await api('list_messages', { project: state.project, status: status || undefined, limit: 200 });
  const sel = h('select', { onchange: (e) => go(`/log${e.target.value ? `?status=${e.target.value}` : ''}`) },
    ['', 'queued', 'held', 'sent', 'delivered', 'opened', 'clicked', 'bounced', 'complained', 'failed', 'cancelled'].map((s) => h('option', { value: s, selected: s === status }, s || 'All')));
  return h('div', {}, h('h1', {}, 'Send log', h('span', { class: 'muted small' }, `${total}`), h('span', { class: 'grow' }), sel), messageTable(messages));
}

// ---------- companies ----------
const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const SLUG_OK = /^[a-z0-9-]+$/;
function goTo(path) { if (location.hash === `#${path}`) route(); else go(path); }
function copyBtn(text, label = 'Copy') {
  return h('button', { class: 'small', title: 'Copy to clipboard', onclick: async (e) => {
    const b = e.currentTarget;
    try { await navigator.clipboard.writeText(text); } catch {
      const ta = h('textarea', { style: 'position:fixed;opacity:0;min-height:0' }); ta.value = text; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    b.textContent = 'Copied'; setTimeout(() => { b.textContent = label; }, 1500);
  } }, label);
}
function snippet(title, text) {
  return h('div', { style: 'margin-top:12px' }, h('div', { class: 'row' }, h('b', { class: 'grow' }, title), copyBtn(text)), h('pre', {}, text));
}

function welcome() {
  return h('div', { class: 'card welcome' },
    h('h1', {}, 'Welcome to Raven'),
    h('p', {}, 'Raven sends email for your companies: newsletters, sequences and one-off messages, driven from this dashboard or by AI agents.'),
    h('p', {}, 'Start by adding a company. You will give it a name and a from address, then connect an email provider (Resend) so it can really send.'),
    h('button', { class: 'primary', onclick: () => go('/company/new') }, 'Add your first company'));
}

async function companiesPage() {
  if (!state.projects.length) return welcome();
  const rows = state.projects.map((p) => {
    const keyCell = h('td', {}, p.own_resend_key ? 'Its own Resend key' : h('span', { class: 'muted' }, 'Server key (checking)'));
    const domCell = h('td', {}, h('span', { class: 'muted small' }, 'checking...'));
    api('email_status', { project: p.slug }).then((st) => {
      keyCell.replaceChildren(st.key_source === 'company' ? 'Its own Resend key' : st.key_source === 'server' ? 'The server key' : h('span', { class: 'warn' }, 'No key yet'));
      fill(domCell, ...(st.domains.length ? st.domains.map((d) => h('div', {}, d.domain, ' ', pill(d.status))) : [h('span', { class: 'muted' }, '-')]),
        st.send_mode !== 'resend' ? h('div', { class: 'small warn' }, 'log mode: nothing is sent') : null);
    }).catch((e) => { domCell.replaceChildren(h('span', { class: 'bad small' }, e.message)); });
    return h('tr', {}, h('td', {}, h('a', { href: `#/company/${p.slug}` }, h('b', {}, p.name)), h('div', { class: 'small muted' }, p.slug)),
      h('td', {}, p.from_email), keyCell, domCell,
      h('td', { class: 'nowrap' }, h('button', { class: 'small', onclick: () => go(`/company/${p.slug}`) }, 'Edit'), ' ',
        h('button', { class: 'small danger', onclick: () => removeDialog(p) }, 'Remove')));
  });
  return h('div', {},
    h('h1', {}, 'Companies', h('span', { class: 'grow' }), h('button', { class: 'primary', onclick: () => go('/company/new') }, 'Add company')),
    h('p', { class: 'muted' }, 'Each company has its own contacts, emails, campaigns and sender address. Open one to change its settings or connect its email.'),
    h('div', { class: 'scroll' }, h('table', {}, h('tr', {}, ['Company', 'Default from address', 'Resend key', 'Sending domains', ''].map((x) => h('th', {}, x))), rows)));
}

function removeDialog(p) {
  const confirmInput = h('input', { placeholder: p.slug, autocomplete: 'off', style: 'width:100%' });
  const del = h('button', { class: 'danger', disabled: true, onclick: act(async () => {
    const r = await api('delete_project', { project: p.slug, confirm: confirmInput.value });
    dlg.close(); dlg.remove();
    await loadProjects();
    toast(`Removed ${p.name}`);
    for (const w of r.warnings || []) toast(w, true);
    goTo('/companies');
  }) }, 'Remove company for good');
  confirmInput.addEventListener('input', () => { del.disabled = confirmInput.value !== p.slug; });
  const dlg = h('dialog', {}, h('h2', { style: 'margin-top:0' }, `Remove ${p.name}?`),
    h('p', {}, 'This cannot be undone. It deletes:'),
    h('ul', {}, ['all contacts and their history', 'all emails, campaigns, triggers and events', 'uploaded files', 'the company\'s API keys', 'its own Resend key and delivery webhook (the Resend account itself is untouched)'].map((x) => h('li', {}, x))),
    h('label', { class: 'f' }, h('span', {}, `Type ${p.slug} to confirm`), confirmInput),
    h('div', { class: 'row' }, h('span', { class: 'grow' }), h('button', { onclick: () => { dlg.close(); dlg.remove(); } }, 'Cancel'), del));
  dlg.addEventListener('cancel', () => dlg.remove());
  document.body.append(dlg); dlg.showModal(); confirmInput.focus();
}

async function companyPage(arg, params) {
  const isNew = arg === 'new';
  const p = isNew ? {} : state.projects.find((x) => x.slug === arg);
  if (!p) return h('div', {}, h('h1', {}, 'Company not found'), h('p', {}, h('a', { href: '#/companies' }, 'Back to companies')));
  let slugTouched = false;
  const slug = h('input', { value: p.slug || '', placeholder: 'acme', readonly: !isNew, oninput: () => { slugTouched = true; } });
  const pname = h('input', { value: p.name || '', placeholder: 'Acme Inc', oninput: () => { if (isNew && !slugTouched) slug.value = slugify(pname.value); } });
  const from = h('input', { value: p.from_email || '', placeholder: 'hello@acme.com' });
  const fromName = h('input', { value: p.from_name || '', placeholder: 'Acme' });
  const reply = h('input', { value: p.reply_to || '', placeholder: 'support@acme.com' });
  const footer = h('input', { value: p.footer || '', placeholder: 'Acme Inc, 1 Main Street, Springfield' });
  const testers = h('input', { value: (p.test_recipients || []).join(', '), placeholder: 'you@acme.com' });
  const cap = h('input', { type: 'number', min: 0, value: p.daily_cap ?? '', placeholder: 'server limit', style: 'max-width:160px' });
  const extra = (p.senders || []).map((x) => ({ ...x }));
  const extraBox = h('div');
  function drawExtra() {
    extraBox.replaceChildren(...extra.map((x, i) => h('div', { class: 'row', style: 'margin-bottom:6px' },
      ...[['key', 'key, e.g. sales', '110px'], ['from_email', 'sales@acme.com', ''], ['from_name', 'From name', ''], ['reply_to', 'Reply-to', '']].map(([k, ph, w]) =>
        h('input', { value: x[k] || '', placeholder: ph, style: w ? `width:${w}` : 'flex:1;min-width:140px', oninput: (ev) => { x[k] = ev.target.value; } })),
      h('button', { title: 'Remove this sender', onclick: () => { extra.splice(i, 1); drawExtra(); } }, '✕'))));
    if (!extra.length) extraBox.append(h('p', { class: 'small muted' }, 'None. Campaigns send from the default address above.'));
  }
  drawExtra();
  const save = h('button', { class: 'primary', onclick: act(async () => {
    const s = slug.value.trim().toLowerCase();
    if (!pname.value.trim()) throw new Error('Give the company a name.');
    if (!SLUG_OK.test(s)) throw new Error('The short name (slug) may only use lowercase letters, digits and dashes.');
    if (isNew && state.projects.some((x) => x.slug === s)) throw new Error(`A company with the short name "${s}" already exists. Pick another one, or open that company to edit it.`);
    if (!from.value.trim()) throw new Error('Enter the default from address.');
    const capText = String(cap.value).trim();
    const input = { slug: s, name: pname.value, from_email: from.value, from_name: fromName.value, reply_to: reply.value, footer: footer.value, test_recipients: splitList(testers.value), senders: extra.filter((x) => x.key || x.from_email) };
    if (capText || !isNew) input.daily_cap = capText ? Number(capText) : null;
    const saved = await api('save_project', input);
    state.project = saved.slug; localStorage.setItem('raven.project', saved.slug);
    await loadProjects();
    toast(isNew ? 'Company added. Now connect its email.' : 'Saved');
    if (isNew) goTo(`/company/${saved.slug}?section=email`); else route();
  }) }, isNew ? 'Add company' : 'Save changes');
  const emailBox = h('div', { id: 'email-section' });
  if (!isNew) {
    emailSection(p, emailBox);
    if (params.get('section') === 'email') setTimeout(() => emailBox.scrollIntoView(), 50);
  }
  return h('div', {},
    h('p', { class: 'small' }, h('a', { href: '#/companies' }, '← All companies')),
    h('h1', {}, isNew ? 'Add a company' : p.name, h('span', { class: 'grow' }), isNew ? null : h('button', { class: 'danger', onclick: () => removeDialog(p) }, 'Remove company')),
    h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Details'),
      h('div', { class: 'row' }, h('div', { class: 'grow' }, field('Name', pname)), h('div', { class: 'grow' }, field(isNew ? 'Short name (slug), used in URLs and by agents' : 'Short name (slug), cannot be changed', slug))),
      h('div', { class: 'row' }, h('div', { class: 'grow' }, field('Default from address (on a domain you control)', from)), h('div', { class: 'grow' }, field('From name', fromName)), h('div', { class: 'grow' }, field('Reply-to', reply))),
      h('div', { class: 'row' }, h('b', { class: 'grow' }, 'More senders'), h('button', { class: 'small', onclick: () => { extra.push({ key: '', from_email: '', from_name: fromName.value, reply_to: '' }); drawExtra(); } }, '+ Add sender')),
      h('p', { class: 'small muted' }, 'Other from addresses, for example on a second domain. Each campaign picks its sender. Every domain must be verified in Resend.'),
      extraBox,
      field('Footer (postal address; required by law in marketing email)', footer),
      field('Test recipients (keys without send rights may only send tests to these; comma separated)', testers),
      field('Daily limit (most emails this company sends in 24 hours; blank to use only the server limit)', cap),
      h('div', { class: 'row' }, save, isNew ? h('span', { class: 'small muted' }, 'You connect email on the next screen.') : null)),
    isNew ? null : emailBox);
}

// ---------- email connection ----------
async function emailSection(p, box) {
  const draw = (st, warnings = []) => box.replaceChildren(emailView(p, st, warnings, draw));
  box.replaceChildren(h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Email connection'), h('p', { class: 'muted' }, 'Checking with Resend...')));
  try { draw(await api('email_status', { project: p.slug })); } catch (e) {
    box.replaceChildren(h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Email connection'), h('p', { class: 'bad' }, e.message), h('button', { onclick: () => emailSection(p, box) }, 'Try again')));
  }
}

function stepCard(n, done, title, ...body) {
  return h('div', { class: `stepcard${done ? ' done' : ''}` },
    h('div', { class: 'num' }, done ? '✓' : String(n)),
    h('div', { class: 'body' }, h('div', { class: 'title' }, title, ' ', h('span', { class: `small ${done ? 'ok' : 'muted'}` }, done ? 'done' : 'not done yet')), ...body));
}

function emailView(p, st, warnings, draw) {
  const own = st.key_source === 'company';
  const hasKey = st.key_source !== 'none';
  const run = (op, extra = {}) => act(async () => { const r = await api(op, { project: p.slug, ...extra }); draw(r, r.warnings || []); });
  const keyInput = h('input', { type: 'password', autocomplete: 'off', placeholder: 're_...', style: 'flex:1;min-width:200px' });
  const secretInput = h('input', { type: 'password', autocomplete: 'off', placeholder: 'whsec_... (optional)', style: 'width:100%' });
  const connect = h('button', { class: 'primary', onclick: act(async () => {
    if (!keyInput.value.trim()) throw new Error('Paste the Resend API key first.');
    const r = await api('connect_email', { project: p.slug, resend_api_key: keyInput.value, webhook_secret: secretInput.value.trim() || undefined });
    keyInput.value = ''; secretInput.value = '';
    toast('Key connected');
    draw(r, r.warnings || []);
  }) }, own ? 'Replace key' : 'Connect');

  const keyStep = stepCard(1, hasKey, 'Resend API key',
    h('p', { class: 'small muted' }, 'Raven sends through Resend. Create an API key at ', h('a', { href: 'https://resend.com/api-keys', target: '_blank', rel: 'noopener' }, 'resend.com/api-keys'),
      ' and choose "Full access" so Raven can set up your domains and delivery stats. A "Sending access" key can send but nothing more.'),
    h('p', {}, own ? h('span', {}, 'Using ', h('b', {}, 'its own key'), ' (saved, never shown again).')
      : st.key_source === 'server' ? h('span', {}, 'Using ', h('b', {}, 'the server\'s key'), ', shared by companies without their own. Connect a key below to give this company its own.')
      : h('span', { class: 'warn' }, 'No key yet. Nothing can be sent for this company until you connect one.')),
    st.key_access === 'sending_only' ? h('p', { class: 'small warn' }, 'This key can only send. Domains and delivery stats cannot be managed from here; check them in Resend, or connect a Full access key.') : null,
    st.key_access === 'error' ? h('p', { class: 'small bad' }, 'Resend returned an error for this key. Check the key and try again.') : null,
    h('div', { class: 'row' }, keyInput, connect, own ? h('button', { class: 'danger', onclick: confirmDo('Disconnect this company\'s own key? It will use the server key if there is one.', async () => { const r = await api('disconnect_email', { project: p.slug }); toast('Disconnected'); draw(r, r.warnings || []); }) }, 'Disconnect') : null),
    h('details', { class: 'small', style: 'margin-top:8px' }, h('summary', { class: 'muted' }, 'I already created the delivery webhook in Resend'),
      h('div', { style: 'margin-top:6px' }, 'Paste its signing secret here before you press Connect.', secretInput)));

  const domainCards = st.domains.map((d) => {
    const ok = d.status === 'verified';
    const canSend = d.ready && !ok;
    return h('div', { class: 'domain' },
      h('div', { class: 'row' }, h('b', {}, d.domain), pill(d.status), h('span', { class: 'small muted grow' }, `for ${d.senders.join(', ')}`),
        d.status === 'not_added' ? h('button', { class: 'primary small', onclick: run('add_domain', { domain: d.domain }) }, 'Add domain') : null,
        hasKey && d.status !== 'not_added' && !ok ? h('button', { class: 'small', onclick: run('verify_domain', { domain: d.domain }) }, 'Check DNS now') : null),
      d.records.length ? h('div', {},
        h('p', { class: 'small muted' }, ok ? 'DNS records (all in place):' : canSend ? 'This domain can send. The record below that is not verified is optional; add it to finish the setup.' : 'Add these records at the company that hosts your DNS (where you bought the domain). It can take minutes to hours to be seen.'),
        h('div', { class: 'scroll' }, h('table', { class: 'dns' }, h('tr', {}, ['Type', 'Name', 'Value', 'Priority', 'Status'].map((x) => h('th', {}, x))),
          d.records.map((r) => h('tr', {}, h('td', {}, r.type),
            h('td', {}, h('div', { class: 'cell' }, h('code', {}, r.name), copyBtn(r.name))),
            h('td', {}, h('div', { class: 'cell' }, h('code', {}, r.value), copyBtn(r.value))),
            h('td', {}, r.priority ?? ''), h('td', {}, pill(r.status))))))) : null);
  });
  const domainsDone = st.domains.length > 0 && st.domains.every((d) => d.ready);
  const domStep = stepCard(2, domainsDone, 'Sending domains',
    !hasKey ? h('p', { class: 'small muted' }, 'Connect a key first.') : null,
    h('p', { class: 'small muted' }, 'Email only reaches inboxes when the domain of each from address is verified with DNS records. The domains come from this company\'s from addresses.'),
    domainCards);

  const hookStep = stepCard(3, st.webhook.on, 'Delivery stats webhook',
    h('p', {}, st.webhook.on ? 'On. Delivered, opened, clicked and bounced events reach Raven.' : 'Off. Raven cannot see opens, clicks or bounces.'),
    h('div', { class: 'row small' }, 'Address: ', h('code', {}, st.webhook.url), copyBtn(st.webhook.url)),
    st.webhook.on ? null : h('p', { class: 'small muted' }, 'To turn it on: with a Full access key and Raven running on a public https address (set RAVEN_DOMAIN or RAVEN_BASE_URL), connect the key again in step 1 and Raven creates the webhook itself. Otherwise add a webhook in Resend for the address above, then paste its signing secret under "I already created the delivery webhook" in step 1 and connect again.'));

  const testStep = stepCard(4, false, 'Send a test',
    h('p', { class: 'small muted' }, 'Open an email, then use Send test to send it to one of your test recipients.'),
    h('a', { class: 'btn', href: '#/emails', onclick: () => { state.project = p.slug; localStorage.setItem('raven.project', p.slug); } }, 'Go to Emails'));

  return h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Email connection'),
    st.send_mode !== 'resend' ? h('div', { class: 'banner warn' }, h('b', {}, 'Log mode: nothing is really sent. '), 'Raven only records emails in the send log. To send for real, set RAVEN_SEND_MODE=resend on the server and restart it.') : null,
    st.can_send ? h('p', { class: 'ok' }, '✓ Ready to send.') : null,
    warnings.map((w) => h('div', { class: 'banner warn' }, w)),
    st.next_steps.length ? h('div', { class: 'banner' }, h('b', {}, 'Next: '), h('ul', {}, st.next_steps.map((x) => h('li', {}, x)))) : null,
    h('div', { class: 'stepcards' }, keyStep, domStep, hookStep, testStep));
}

// ---------- settings ----------
async function settings() {
  const keys = await api('list_api_keys');
  const keyName = h('input', { placeholder: 'key name, e.g. acme-app' });
  const keyProject = h('select', {}, h('option', { value: '' }, 'All companies'), state.projects.map((x) => h('option', { value: x.slug }, x.name)));
  const keySend = h('input', { type: 'checkbox' });
  const keyOut = h('div');
  return h('div', {},
    h('h1', {}, 'Settings'),
    h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'API keys'),
      h('p', { class: 'small muted' }, 'Keys let apps and AI agents use Raven. Without send rights a key can record events, manage contacts and draft emails and campaigns, but you approve campaigns in this dashboard. With send rights it can also start them. Pick one company to keep the key away from the others. Company settings and email connections live under ', h('a', { href: '#/companies' }, 'Companies'), '.'),
      h('div', { class: 'row' }, keyName, keyProject, h('label', { class: 'row small' }, keySend, 'can send'), h('button', { class: 'primary', onclick: act(async () => {
        const r = await api('create_api_key', { name: keyName.value, project: keyProject.value || undefined, can_send: keySend.checked });
        const o = location.origin, slugEx = keyProject.value || state.project || 'acme';
        keyOut.replaceChildren(h('div', { class: 'banner' },
          h('b', {}, 'Your new key. Copy it now, it is shown only once.'),
          h('div', { class: 'row', style: 'margin-top:6px' }, h('code', { class: 'grow', style: 'word-break:break-all' }, r.key), copyBtn(r.key)),
          snippet('Claude Code', `claude mcp add --transport http raven ${o}/mcp --header "Authorization: Bearer ${r.key}"`),
          snippet('Cursor (mcp.json)', JSON.stringify({ mcpServers: { raven: { url: `${o}/mcp`, headers: { Authorization: `Bearer ${r.key}` } } } })),
          snippet('curl: record an event from your app', `curl -X POST ${o}/api/track_event -H "Authorization: Bearer ${r.key}" -H "Content-Type: application/json" -d '{"project":"${slugEx}","email":"jane@example.com","event":"signup"}'`)));
      }) }, 'Create key')), keyOut,
      h('div', { class: 'scroll' }, h('table', { style: 'margin-top:12px' }, h('tr', {}, ['Name', 'Prefix', 'Company', 'Can send', 'Last used', ''].map((x) => h('th', {}, x))),
        keys.map((k) => h('tr', {}, h('td', {}, k.name), h('td', {}, h('code', {}, k.prefix)), h('td', {}, k.project || 'all'), h('td', {}, k.can_send ? 'yes' : 'no'), h('td', { class: 'small muted' }, when(k.last_used_at)),
          h('td', {}, h('button', { class: 'small danger', onclick: confirmDo(`Revoke ${k.name}?`, async () => { await api('revoke_api_key', { key_id: k.id }); route(); }) }, 'Revoke'))))))));
}

// ---------- router ----------
async function loadProjects() {
  state.projects = await api('list_projects');
  if (!state.projects.some((p) => p.slug === state.project)) state.project = state.projects[0]?.slug || '';
}

async function route() {
  const [path, qs] = location.hash.slice(2).split('?');
  const params = new URLSearchParams(qs || '');
  const [page, arg] = path.split('/');
  const needsProject = page && !['settings', 'companies', 'company'].includes(page);
  try {
    if (needsProject && !state.project) return shell('companies', welcome());
    const content =
      page === 'contacts' ? await contacts(params)
      : page === 'contact' ? await contactPage(decodeURIComponent(arg))
      : page === 'emails' ? await emails()
      : page === 'email' ? await emailEditor(arg)
      : page === 'campaigns' ? await campaigns()
      : page === 'campaign' ? await campaignPage(arg)
      : page === 'triggers' ? await triggersPage()
      : page === 'log' ? await logPage(params)
      : page === 'companies' ? await companiesPage()
      : page === 'company' ? await companyPage(arg, params)
      : page === 'settings' ? await settings()
      : await overview();
    const active = { contact: 'contacts', email: 'emails', campaign: 'campaigns', company: 'companies' }[page] ?? page ?? '';
    shell(active, content);
  } catch (err) {
    shell(page || '', h('div', {}, h('h1', {}, 'Something went wrong'), h('p', { class: 'bad' }, err.message)));
  }
}

async function start() {
  const s = await fetch('/session').then((r) => r.json());
  state.sendMode = s.send_mode;
  if (!s.ok) {
    const failed = new URLSearchParams(location.search).get('login') === 'failed';
    $app.replaceChildren(h('form', { class: 'login card', method: 'post', action: '/login' },
      h('h1', {}, '🐦‍⬛ Raven'), failed && h('p', { class: 'bad' }, 'Wrong password.'),
      h('input', { type: 'password', name: 'password', placeholder: 'Password', autofocus: true }), h('button', { class: 'primary', style: 'width:100%' }, 'Sign in')));
    return;
  }
  await loadProjects();
  window.addEventListener('hashchange', route);
  route();
}
start();
