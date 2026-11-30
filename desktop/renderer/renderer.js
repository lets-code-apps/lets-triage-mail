// The main window page. It has no Node and no Electron (contextIsolation + sandbox); the only
// bridge is the nine functions the preload exposed as `window.triageMail`: getState, onState,
// onCheckResult, command, getStatus, getSettings, setSetting, getConfig and editAccount.
//
// Everything the engine reports is hostile data (config names, engine sentences, server and folder
// names, engine log lines), so it is always written with textContent on elements made by
// createElement, never as markup. The strings were built in the main process (popup-model.ts); a
// pill's colour class comes only from the allow-list below. Account edits go through editAccount
// (main validates them and the engine writes the config); this page never sees a config file, and a
// typed password is cleared from its field as soon as the call returns.

const api = window.triageMail;

const TONES = ['positive', 'attention', 'danger', 'muted'];
// Check item status -> pill tone.
const CHECK_TONES = { ok: 'positive', warn: 'attention', fail: 'danger' };
const REFRESH_MS = 5_000;
const SVG_NS = 'http://www.w3.org/2000/svg';

const $ = (id) => document.getElementById(id);
const summaryEl = $('summary');
const rowsEl = $('rows');
const detailEl = $('detail');
const checksEl = $('checks');
const toggleBtn = $('toggle');
const logEl = $('log');
const logBtn = $('logbtn');

// The three modes, as the engine words them, with the config keys each one sets. Flagging is set
// before dry_run so an account is never live with the wrong flagging.
const MODES = [
	{
		word: 'dry-run',
		label: 'dry run',
		note: 'Nothing changes on the server; results go to the digest.',
		changes: [{ key: 'dry_run', value: true }],
	},
	{
		word: 'classify-only',
		label: 'classify only',
		note: 'Mail is classified for the digest; no flags are set on the server.',
		changes: [
			{ key: 'flagging', value: false },
			{ key: 'dry_run', value: false },
		],
	},
	{
		word: 'live',
		label: 'classify and sort',
		note: 'Mail is classified and flag colours are set on the server. Nothing is moved or deleted.',
		changes: [
			{ key: 'flagging', value: true },
			{ key: 'dry_run', value: false },
		],
	},
];

let section = 'accounts';
let engineView = null;
let statusPayload = null;
let checkResult = null;
let selected = null; // account name
let config = null; // the trimmed `config show` (or its error), from getConfig
let adding = false; // the detail pane shows the add form
let busy = false; // an account call is running
let detailKey = ''; // what the detail pane was built from; it is only rebuilt when this changes
let passwordOpen = false;
const testReports = {}; // account name -> the last test result shown in its detail
let logOpen = false;
let checking = null; // { startedAt } while a check runs
let checkTimer = null;
let checkedAt = ''; // HH:MM of the last result
let showResults = true;

const clear = (node) => {
	while (node.firstChild !== null) node.removeChild(node.firstChild);
};

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

// A design glyph from the sprite in index.html.
function icon(name, px) {
	const svg = document.createElementNS(SVG_NS, 'svg');
	svg.setAttribute('class', 'icon');
	svg.setAttribute('width', String(px));
	svg.setAttribute('height', String(px));
	svg.setAttribute('aria-hidden', 'true');
	const use = document.createElementNS(SVG_NS, 'use');
	use.setAttribute('href', '#i-' + name);
	svg.append(use);
	return svg;
}

// Only a name from the allow-list may become a class; anything else gets the neutral style.
function pill(tone, text) {
	return el('span', TONES.includes(tone) ? 'pill ' + tone : 'pill', text);
}

function renderState(view) {
	if (!view) return;
	engineView = view;
	renderEngine();
	if (logOpen) loadSettings(); // the log changes with the engine
}

function renderCheck(result) {
	if (!result) return;
	checkResult = result;
	checkedAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
	showResults = true; // a fresh result is shown; hiding it is the user's call
	renderChecks();
	show('settings');
}

function show(next) {
	section = next;
	render();
}

function render() {
	for (const button of document.querySelectorAll('.nav button')) {
		if (button.dataset.section === section) button.setAttribute('aria-current', 'page');
		else button.removeAttribute('aria-current');
	}
	const accounts = section === 'accounts';
	$('list').hidden = !accounts;
	detailEl.hidden = !accounts;
	$('settings').hidden = accounts;
	if (accounts) renderAccounts();
	else renderEngine();
}

// What the status view says about the accounts, or the engine's own error line.
function accountsView() {
	if (!statusPayload || statusPayload.kind === 'idle') return { summary: '', accounts: [] };
	if (statusPayload.kind === 'error') return { summary: String(statusPayload.message), accounts: [] };
	return statusPayload.view;
}

// The status rows and the config's accounts, joined by account name. The status wins for state,
// pill, note and counts; an account that is only in the config (just added, engine not restarted
// yet) gets a muted "not running" pill.
function mergedAccounts(view) {
	const fromConfig = config && config.ok ? config.accounts : [];
	const rows = [];
	for (const c of fromConfig) {
		const st = view.accounts.find((a) => a.name === c.name);
		rows.push({
			name: c.name,
			user: c.username,
			host: c.host,
			port: c.port,
			tls: c.tls,
			mode: st ? st.mode : c.mode,
			state: st ? st.state : 'not running',
			tone: st ? st.tone : 'muted',
			note: st ? st.note : '',
			counts: st ? st.counts : '',
			initials: st ? st.initials : initialsOf(c.name),
		});
	}
	for (const st of view.accounts) {
		if (!rows.some((r) => r.name === st.name)) rows.push({ ...st, user: '', host: '', port: 0, tls: '' });
	}
	return rows;
}

// First letters of the first two words, like the popup's avatar.
const initialsOf = (name) =>
	name
		.split(/\s+/)
		.filter(Boolean)
		.slice(0, 2)
		.map((word) => [...word][0].toUpperCase())
		.join('');

function renderAccounts() {
	const view = accountsView();
	summaryEl.textContent = view.summary;
	// The 5 s poll rebuilds the rows; keep keyboard focus on the same account.
	const focused = rowsEl.contains(document.activeElement) ? document.activeElement.dataset.name : undefined;
	clear(rowsEl);

	const accounts = mergedAccounts(view);
	if (!accounts.some((a) => a.name === selected)) selected = accounts.length > 0 ? accounts[0].name : null;

	for (const account of accounts) {
		const row = el('button', 'row');
		row.type = 'button';
		row.dataset.name = account.name;
		row.title = account.note;
		row.setAttribute('aria-pressed', String(!adding && account.name === selected));
		const line = el('div', 'line');
		line.append(el('span', 'name', account.name), el('span', 'meta', account.mode));
		const text = el('div', 'text');
		text.append(line);
		if (account.user) text.append(el('span', 'meta user', account.user));
		text.append(el('span', 'meta note', account.note), pill(account.tone, account.state));
		row.append(el('span', 'avatar', account.initials), text, icon('chevron-right', 16));
		row.addEventListener('click', () => {
			selected = account.name;
			adding = false;
			passwordOpen = false;
			renderAccounts();
		});
		rowsEl.append(row);
		if (account.name === focused) row.focus();
	}
	// With no accounts at all the only useful detail is the add form.
	const showAdd = adding || (config !== null && accounts.length === 0);
	const account = accounts.find((a) => a.name === selected);
	const key = showAdd ? 'add' : JSON.stringify(account ?? null) + (config && !config.ok ? config.error : '');
	// The detail holds form fields: a poll must not wipe what is being typed or a call in flight.
	if (key === detailKey || busy || (passwordOpen && !showAdd)) return;
	detailKey = key;
	clear(detailEl);
	if (showAdd) renderAddForm();
	else if (account) renderAccountDetail(account);
	if (config && !config.ok && !config.missing) detailEl.append(el('p', 'meta form-error', config.error));
}

// --- the accounts forms ------------------------------------------------------------------

// A labelled input with an optional helper line (real label/for, helper tied by aria-describedby).
function field(id, label, attrs, helper) {
	const wrap = el('div', 'field');
	const labelEl = el('label', '', label);
	labelEl.htmlFor = id;
	const input = el('input');
	input.id = id;
	for (const [k, v] of Object.entries(attrs)) input.setAttribute(k, v);
	wrap.append(labelEl, input);
	if (helper) {
		const note = el('p', 'helper', helper);
		note.id = id + '-help';
		input.setAttribute('aria-describedby', note.id);
		wrap.append(note);
	}
	return { wrap, input };
}

// A button whose label can swap to "adding…" with the busy dot while its call runs.
function button(label, kind, onClick) {
	const b = el('button', 'btn ' + kind);
	b.type = 'button';
	b.append(el('span', '', label));
	b.addEventListener('click', onClick);
	return b;
}

// Runs one account call: every control in the detail pane is disabled meanwhile, the pressed
// button shows its busy label, and the result (or a thrown error) comes back as a plain object.
async function runCall(pressed, busyLabel, call) {
	busy = true;
	const controls = [...detailEl.querySelectorAll('button, input')];
	for (const c of controls) c.disabled = true;
	const label = pressed.querySelector('span');
	const original = label.textContent;
	label.textContent = busyLabel;
	pressed.prepend(el('span', 'busy-dot'));
	let result;
	try {
		result = await call();
	} catch (failed) {
		result = { ok: false, error: String(failed) };
	}
	busy = false;
	// The page may have been rebuilt meanwhile (selection change): only touch nodes still attached.
	for (const c of controls) c.disabled = false;
	label.textContent = original;
	pressed.querySelector('.busy-dot')?.remove();
	return result ?? { ok: false, error: 'no answer' };
}

function setMessage(node, text, isError) {
	node.textContent = text;
	node.classList.toggle('form-error', Boolean(isError));
}

const restartNote = (result) => (result.restart === 'external' ? ' Restart triage to apply.' : '');

// Check items in the settings check's own rendering.
function appendChecks(container, report) {
	const items = (report && report.items) || [];
	if (items.length === 0) container.append(el('p', '', 'All checks passed.'));
	for (const item of items) {
		const row = el('div');
		row.append(pill(CHECK_TONES[item.status], String(item.status)), el('span', 'area', item.area), el('span', 'msg', item.message));
		if (item.hint) row.append(el('span', 'msg meta', item.hint));
		container.append(row);
	}
}

function reloadAccounts() {
	detailKey = '';
	return loadConfig().then(() => {
		refresh();
		renderAccounts();
	});
}

function renderAddForm() {
	const form = el('form', 'account-form');
	form.noValidate = true;
	form.addEventListener('submit', (event) => event.preventDefault());
	form.append(el('h2', '', 'add account'));
	const name = field('f-name', 'name', { type: 'text', autocomplete: 'off', maxlength: '64' });
	const host = field('f-host', 'IMAP server', { type: 'text', autocomplete: 'off', placeholder: 'imap.example.com' });
	const port = field('f-port', 'port', { type: 'number', min: '1', max: '65535', value: '993', inputmode: 'numeric' });
	port.input.setAttribute('autocomplete', 'off');
	const user = field('f-user', 'user', { type: 'email', autocomplete: 'username' });
	const pass = field('f-pass', 'password', { type: 'password', autocomplete: 'current-password' }, 'If your provider uses app passwords, paste one here.');
	const server = el('div', 'field-row');
	server.append(host.wrap, port.wrap);
	host.wrap.classList.add('grow');
	const message = el('p', 'form-msg');
	message.setAttribute('aria-live', 'polite');
	const results = el('div', 'checks');
	results.setAttribute('aria-live', 'polite');

	const values = () => ({
		name: name.input.value.trim(),
		host: host.input.value.trim(),
		username: user.input.value.trim(),
		port: port.input.value === '' ? undefined : Number(port.input.value),
		password: pass.input.value,
	});
	const complete = (v) => v.host && v.username && v.password;
	let lastTest = null;

	const test = button('test connection', 'secondary', async () => {
		const v = values();
		if (!complete(v)) return setMessage(message, 'Fill in the server, user and password to test.', true);
		setMessage(message, '', false);
		clear(results);
		const result = await runCall(test, 'testing…', () => api.editAccount('test', { host: v.host, port: v.port, username: v.username, password: v.password }));
		if (result.report) {
			lastTest = result.report;
			appendChecks(results, result.report);
		} else setMessage(message, String(result.error), true);
	});
	const add = button('add account', 'primary', async () => {
		const v = values();
		if (!v.name || !complete(v)) return setMessage(message, 'Fill in the name, server, user and password.', true);
		setMessage(message, '', false);
		const result = await runCall(add, 'adding…', () => api.editAccount('add', v));
		pass.input.value = ''; // the password does not stay in the page
		if (!result.ok) return setMessage(message, String(result.error), true);
		if (lastTest) testReports[v.name] = { report: lastTest };
		selected = v.name;
		adding = false;
		await reloadAccounts();
		setMessage(accountMsg(), 'Added.' + restartNote(result), false);
	});
	add.prepend(icon('plus', 18));
	const buttons = el('div', 'btns');
	buttons.append(add, test);
	const note = el('p', 'meta', 'New accounts start in dry run: nothing changes on the server until you change the mode.');
	form.append(name.wrap, server, user.wrap, pass.wrap, buttons, message, results, note);
	detailEl.append(form);
}

// The message line of the selected account's detail (it exists once the detail was rebuilt).
const accountMsg = () => detailEl.querySelector('.form-msg') ?? el('p');

function renderAccountDetail(account) {
	detailEl.append(el('h2', '', account.name), pill(account.tone, account.state), el('p', 'meta', account.user));
	detailEl.append(el('p', '', account.note), el('p', '', account.counts));
	const message = el('p', 'form-msg');
	message.setAttribute('aria-live', 'polite');

	// mode
	const modes = el('section', 'group');
	const modeLabel = el('h3', '', 'mode');
	modeLabel.id = 'lbl-mode';
	const seg = el('div', 'seg');
	seg.setAttribute('role', 'radiogroup');
	seg.setAttribute('aria-labelledby', 'lbl-mode');
	const current = MODES.find((m) => m.word === account.mode);
	const modeNote = el('p', 'meta', current ? current.note : '');
	for (const mode of MODES) {
		const b = el('button');
		b.append(el('span', '', mode.label));
		b.type = 'button';
		b.setAttribute('role', 'radio');
		b.setAttribute('aria-checked', String(mode === current));
		b.addEventListener('click', async () => {
			if (mode === current) return;
			const result = await runCall(b, mode.label, () => api.editAccount('set', { name: account.name, changes: mode.changes }));
			await reloadAccounts();
			setMessage(accountMsg(), result.ok ? 'Mode saved.' + restartNote(result) : String(result.error), !result.ok);
		});
		seg.append(b);
	}
	modes.append(modeLabel, seg, modeNote);

	// connection
	const connection = el('section', 'group');
	connection.append(el('h3', '', 'connection'));
	for (const [label, value] of [['host', account.host], ['port', account.port ? String(account.port) : ''], ['user', account.user], ['tls', account.tls]]) {
		if (value) connection.append(el('p', 'meta kv', label + ': ' + value));
	}
	const results = el('div', 'checks');
	results.setAttribute('aria-live', 'polite');
	const shown = testReports[account.name];
	if (shown) appendChecks(results, shown.report);
	const test = button('test connection', 'secondary', async () => {
		clear(results);
		const result = await runCall(test, 'testing…', () => api.editAccount('test', { name: account.name }));
		if (result.report) {
			testReports[account.name] = { report: result.report };
			appendChecks(results, result.report);
		} else setMessage(message, String(result.error), true);
	});
	connection.append(test, results);

	// password
	const password = el('section', 'group');
	password.append(el('h3', '', 'password'));
	const open = button('update password', 'secondary', () => {
		passwordOpen = true;
		open.hidden = true;
		const pass = field('f-newpass', 'new password', { type: 'password', autocomplete: 'new-password' }, "Stored in your Mac's Keychain. Plain letters, digits and symbols only.");
		const save = button('save', 'primary', async () => {
			const result = await runCall(save, 'saving…', () => api.editAccount('password', { name: account.name, password: pass.input.value }));
			pass.input.value = '';
			if (!result.ok) return setMessage(message, String(result.error), true);
			passwordOpen = false;
			await reloadAccounts();
			setMessage(accountMsg(), 'Password saved.' + restartNote(result), false);
		});
		const cancel = button('cancel', 'ghost', () => {
			pass.input.value = '';
			passwordOpen = false;
			detailKey = '';
			renderAccounts();
		});
		const row = el('div', 'btns');
		row.append(save, cancel);
		password.append(pass.wrap, row);
		pass.input.focus();
	});
	password.append(open);

	// remove
	const remove = button('remove account', 'ghost danger', async () => {
		const result = await runCall(remove, 'removing…', () => api.editAccount('remove', { name: account.name }));
		if (!result.ok) return setMessage(message, result.error === 'Cancelled.' ? '' : String(result.error), true);
		delete testReports[account.name];
		selected = null;
		await reloadAccounts();
	});
	detailEl.append(modes, connection, password, remove, message);
}

// The engine row: its state line (with the bounded stderr tail the engine printed before dying)
// and one button, "pause triage" while the app's engine runs, otherwise "start triage"; busy
// while starting or stopping.
function renderEngine() {
	if (!engineView) return;
	const tail = Array.isArray(engineView.failureTail) ? engineView.failureTail : [];
	const state = 'Engine: ' + String(engineView.state);
	const retry = engineView.restartInSeconds == null ? '' : '\nrestarting in ' + engineView.restartInSeconds + ' s…';
	$('engineNote').textContent = (tail.length > 0 ? state + ' — ' + tail.join('\n') : state) + retry;
	const running = engineView.state === 'running';
	const busy = engineView.state === 'starting' || engineView.state === 'stopping';
	$('toggleLabel').textContent = busy ? (engineView.state === 'starting' ? 'starting…' : 'pausing…') : running ? 'pause triage' : 'start triage';
	toggleBtn.querySelector('use').setAttribute('href', running ? '#i-pause' : '#i-play');
	toggleBtn.querySelector('.icon').toggleAttribute('hidden', busy); // SVG elements have no .hidden property
	toggleBtn.querySelector('.busy-dot').hidden = !busy;
	const idle = engineView.state === 'stopped' || engineView.state === 'failed';
	toggleBtn.disabled = busy || (!running && (!idle || Boolean(accountsView().startDisabled)));
}

const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

// The setup check row: the note, the main button and the results toggle follow one of three
// states: never run, running (with an elapsed-seconds counter), or done.
function renderCheckRow() {
	const note = $('checkNote');
	const button = $('checkbtn');
	button.disabled = checking !== null;
	button.querySelector('.busy-dot').hidden = checking === null;
	$('resultsbtn').hidden = checking !== null || !checkResult;
	$('resultsbtn').textContent = showResults ? 'hide results' : 'show results';
	checksEl.hidden = !showResults;
	if (checking !== null) {
		const n = accountsView().accounts.length;
		const seconds = Math.floor((Date.now() - checking.startedAt) / 1000);
		$('checkLabel').textContent = 'checking…';
		note.textContent = 'Checking the model and ' + (n > 0 ? plural(n, 'account') : 'accounts') + '… ' + seconds + ' s';
	} else if (!checkResult) {
		$('checkLabel').textContent = 'check setup';
		note.textContent = 'Validates config, model and accounts.';
	} else {
		$('checkLabel').textContent = 'check again';
		const report = checkResult.report;
		note.textContent = checkResult.error
			? 'Check failed'
			: 'Checked at ' + checkedAt + (report ? ' · ' + plural(report.warnings, 'warning') + ', ' + report.failed + ' failed' : '');
	}
}

function renderChecks() {
	clear(checksEl);
	renderCheckRow();
	if (!checkResult) return;
	if (checkResult.error) {
		checksEl.append(el('p', '', 'Check failed: ' + String(checkResult.error)));
		return;
	}
	appendChecks(checksEl, checkResult.report);
}

// Paint the settings main reported: appearance, open at login, the log, and a one-shot "open on
// settings" hint from the popup's settings button.
function applySettings(s) {
	if (!s) return;
	for (const button of document.querySelectorAll('#appearance button')) {
		button.setAttribute('aria-checked', String(button.dataset.value === s.appearance));
	}
	$('login').checked = Boolean(s.openAtLogin);
	// The two first-run notification switches: rows on the settings screen (board decision 2026-11-27,
	// so an install that skipped setup can still turn them on). main reports them, the page paints them.
	const notifyReply = $('notifyReply');
	const notifyOffline = $('notifyOffline');
	if (notifyReply) notifyReply.checked = s.notifyReply !== false;
	if (notifyOffline) notifyOffline.checked = s.notifyOffline !== false;
	logEl.textContent = Array.isArray(s.log) ? s.log.join('\n') : '';
	if (s.section === 'settings') show('settings');
}

function loadSettings() {
	void Promise.resolve(api.getSettings()).then(applySettings);
}

// The config's accounts (host, user, mode) for the list and the detail; a failure is kept as a message.
function loadConfig() {
	return Promise.resolve(api.getConfig()).then(
		(c) => {
			if (c) config = c;
		},
		(failed) => {
			config = { ok: false, error: String(failed), missing: false };
		},
	);
}

// One round-trip: ask, paint. Main answers `idle` while the window is hidden.
function refresh() {
	void loadConfig().then(() => {
		if (section === 'accounts') renderAccounts();
	});
	void Promise.resolve(api.getStatus()).then(
		(payload) => {
			if (!payload || payload.kind === 'idle') return;
			statusPayload = payload;
			render();
		},
		(failed) => {
			statusPayload = { kind: 'error', message: 'Status unavailable: ' + String(failed) };
			render();
		},
	);
}

// Bootstrap the CURRENT engine state on load, then subscribe to changes. Without the getState() call,
// a window opened while the engine is already running would show a blank state with both controls
// enabled until the next transition. onCheckResult lets the tray's "Check setup" (which this page
// did not trigger) show up here too.
void api.getState().then(renderState);
api.onState(renderState);
api.onCheckResult(renderCheck);

for (const button of document.querySelectorAll('.nav button')) {
	button.addEventListener('click', () => show(button.dataset.section));
}
for (const button of document.querySelectorAll('#appearance button')) {
	button.addEventListener('click', () => {
		void api.setSetting('appearance', button.dataset.value).then(applySettings);
	});
}
$('login').addEventListener('change', (event) => {
	void api.setSetting('openAtLogin', event.target.checked).then(applySettings);
});
// The two notification switches write back through the same validated setSetting (main's allow-list
// accepts these two booleans; `setupDone` is deliberately absent from it).
const notifyReplyInput = $('notifyReply');
if (notifyReplyInput) {
	notifyReplyInput.addEventListener('change', (event) => {
		void api.setSetting('notifyReply', event.target.checked).then(applySettings);
	});
}
const notifyOfflineInput = $('notifyOffline');
if (notifyOfflineInput) {
	notifyOfflineInput.addEventListener('change', (event) => {
		void api.setSetting('notifyOffline', event.target.checked).then(applySettings);
	});
}
$('addbtn').addEventListener('click', () => {
	adding = true;
	passwordOpen = false;
	renderAccounts();
	const first = document.getElementById('f-name');
	if (first) first.focus();
});
toggleBtn.addEventListener('click', () => {
	void api.command(engineView && engineView.state === 'running' ? 'stop' : 'start').then((r) => {
		renderState(r.view);
		refresh();
	});
});
$('checkbtn').addEventListener('click', () => {
	checking = { startedAt: Date.now() };
	checkTimer = setInterval(renderCheckRow, 1000);
	renderCheckRow();
	// Whatever happens, the busy state ends with the answer.
	const done = (result) => {
		clearInterval(checkTimer);
		checking = null;
		renderCheck(result ?? { error: 'no answer' });
	};
	void Promise.resolve(api.command('check')).then(done, (failed) => done({ error: String(failed) }));
});
$('resultsbtn').addEventListener('click', () => {
	showResults = !showResults;
	renderCheckRow();
});
logBtn.addEventListener('click', () => {
	logOpen = !logOpen;
	logEl.hidden = !logOpen;
	logBtn.textContent = logOpen ? 'hide log' : 'show log';
	logBtn.setAttribute('aria-expanded', String(logOpen));
	if (logOpen) loadSettings();
});

// A window shown again (or focused after the popup's settings button) repaints now, not in 5 s.
document.addEventListener('visibilitychange', () => {
	if (document.visibilityState === 'visible') {
		refresh();
		loadSettings();
	}
});
window.addEventListener('focus', loadSettings);

// --- first-run onboarding ---------------------------------------------------------------
//
// The setup column (`#setup` in index.html) replaces the account/settings panes in the same window; the app
// bar is unchanged. This page owns the step number; main answers a ready-to-print view for the step it is on
// (channel `ltm.setup` = the tenth bridge function). Every string is written with textContent, the pill tone
// comes only from the four-name allow-list, and every control sends a closed op name — this page never formats
// engine text, never becomes a flag, and reaches no network or browser page. main paints the strings; the page
// sends ops and repaints from the view each op returns.

const setupEl = $('setup');
const stepListEl = $('stepList');
const stepTitleEl = $('stepTitle');
// Focusable on purpose, but only programmatically: a step change focuses it (see paintSetup), it is never
// reachable by Tab on its own.
stepTitleEl.tabIndex = -1;
const stepTextEl = $('stepText');
const stepBodyEl = $('stepBody');
const backBtn = $('setupBack');
const nextBtn = $('setupNext');
const panesEl = document.querySelector('.panes');
const SETUP_STEPS = ['accounts', 'mode', 'model', 'digest'];
const SETUP_SPRITE = ['mail', 'settings', 'play', 'pause', 'arrow-up-right', 'plus', 'chevron-right'];
let setupActive = false;
let setupCurrent = null; // the last view main painted
let setupModelSaved = false; // an op has saved the chosen model, so continue advances instead of saving again
let setupDetectStarted = false; // a detect has run this session; the model step's placeholder triggers at most one probe
// The values the user chose on each step, kept in the page so Continue submits them and a repaint does not
// lose them: the mode choice and the model choice, the runtime address, and the digest/notification settings.
let setupChosenMode = ''; // mode step: the segment the user clicked (empty = the preselected choice)
let setupChosenModel = ''; // model step: the installed model the user picked
let setupAddress = ''; // the runtime address typed into any model-step field; feeds detect/pull/save
let setupDigestEnabled = true;
let setupDigestTime = '';
let setupNotifyReply = true;
let setupNotifyOffline = true;

// A label + input pair for the runtime address / send-at / account fields (reuses the .field component).
function setupField(field) {
	if (field.kind === 'switch') {
		const row = el('div', 'switch-row');
		row.append(el('div', 'lbl', field.label));
		const input = el('input', 'switch');
		input.type = 'checkbox';
		input.setAttribute('role', 'switch');
		input.checked = field.checked === true;
		row.append(input);
		if (field.note) row.append(el('span', 'switch-note', field.note));
		return row;
	}
	const wrap = field.glyph === 'clock' ? el('div', 'field-time') : el('div', 'field');
	const field2 = wrap.classList.contains('field') ? wrap : el('div', 'field');
	field2.append(el('label', '', field.label));
	const input = el('input');
	input.type = field.kind === 'password' ? 'password' : 'text';
	input.setAttribute('autocomplete', 'off');
	if (field.placeholder) input.placeholder = field.placeholder;
	if (field.value !== undefined) input.value = field.value;
	field2.append(input);
	if (field.helper) field2.append(el('p', 'helper', field.helper));
	if (wrap !== field2) wrap.append(field2);
	return wrap;
}

// The footer: back (only after the first step), a spacer, and Continue labelled by main's nextLabel and
// disabled by nextOff. The footer buttons persist across steps, so their click handlers are attached once.
function renderSetupFoot(view) {
	const index = SETUP_STEPS.indexOf(view.step);
	backBtn.hidden = !(index > 0);
	nextBtn.classList.remove('primary', 'secondary');
	nextBtn.classList.add(view.nextVariant === 'secondary' ? 'secondary' : 'primary');
	nextBtn.textContent = view.nextLabel || 'continue';
	nextBtn.disabled = view.nextOff === true;
}

// The digest step's final writes, chained honestly: a write that does not answer with a fresh
// view (an error, a session that has gone, no answer at all) stops the chain right there —
// settings and "start triage" never run, so setup cannot finish with preferences the engine
// rejected (round-2 finding 1: a null that fell through used to call start anyway). A named
// function of its inputs so the node test can run the real chain against a fake setup().
async function setupDigestChain(setup, digestFields, settingsFields) {
	const digest = await setup('digest', digestFields);
	if (!digest || digest.kind !== 'view') return digest;
	const settings = await setup('settings', settingsFields);
	if (!settings || settings.kind !== 'view') return settings;
	return await setup('start', {});
}

// Continue per step, decided from the view main just painted: digest's "start triage" ends setup; model saves
// the chosen model once then advances; any other step advances to the next, which main answers.
function setupContinue() {
	if (!setupCurrent || nextBtn.disabled) return;
	const step = setupCurrent.step;
	if (step === 'digest') {
		// The digest step's edits must reach main before setup is called done: write the digest and the
		// notification switches the page still shows, each from its retained value, then start triage.
		// setupDigestChain stops the chain on any write that did not answer with a view.
		void setupDigestChain(
			(op, fields) => api.setup(op, fields),
			{ enabled: setupDigestEnabled, time: setupDigestTime },
			{ notifyReply: setupNotifyReply, notifyOffline: setupNotifyOffline },
		).then(applySetupResult);
		return;
	}
	if (step === 'mode') {
		// Continue submits the selected mode (the preselected choice if no segment was clicked); main applies
		// the writes behind the go-live confirm and falls back to classify only on decline. Only advance to the
		// model step once that write answers.
		const choice = setupChosenMode || setupCurrent.selected || 'classify-and-sort';
		void api
			.setup('mode', { choice })
			.then((r) => {
				if (r && r.kind === 'view') return api.setup('view', { step: 'model' });
				applySetupResult(r);
				return null;
			})
			.then((r) => applySetupResult(r));
		return;
	}
	if (step === 'model' && !setupModelSaved && setupCurrent.options && setupCurrent.options.length > 0) {
		setupModelSaved = true;
		void setupModelSave((op, fields) => api.setup(op, fields), setupChosenModel, setupCurrent.selected || '', setupAddress).then(applySetupResult);
		return;
	}
	const next = SETUP_STEPS[SETUP_STEPS.indexOf(step) + 1];
	void api.setup('view', { step: next }).then(applySetupResult);
}

function applySetupResult(result) {
	if (!result) return;
	if (result.kind === 'done') endSetup();
	else if (result.kind === 'view') paintSetup(result.view);
	else if (result.kind === 'error') {
		const note = el('p', 'setup-error');
		note.textContent = String(result.message);
		note.classList.add('form-error');
		stepBodyEl.append(note);
	}
	// idle: main has no session for this page; the normal panes stay.
}

// Paint one step from the view main built: the step list, the heading, the body for this step, and the footer.
function paintSetup(view) {
	const previousStep = setupCurrent === null ? null : setupCurrent.step;
	setupCurrent = view;
	if (view.step !== 'model') setupModelSaved = false;
	if (view.step === 'model' && view.pill === 'ready') setupModelSaved = true;
	// Releasing a step clears that step's retained selection, so re-entering it starts from main's view.
	if (view.step !== 'mode') setupChosenMode = '';
	if (view.step !== 'model') setupChosenModel = '';

	clear(stepListEl);
	const index = SETUP_STEPS.indexOf(view.step);
	for (let i = 0; i < SETUP_STEPS.length; i += 1) {
		const li = el('li', i < index ? 'done' : i === index ? 'current' : 'todo');
		const bubble = el('span', 'bubble');
		bubble.setAttribute('aria-hidden', 'true');
		bubble.textContent = i < index ? '\u2713' : String(i + 1);
		const label = el('span', '', SETUP_STEPS[i]);
		if (i === index) li.setAttribute('aria-current', 'step');
		const sr = el('span', 'visually-hidden', i < index ? ', done' : '');
		li.append(bubble, label, sr);
		stepListEl.append(li);
	}

	stepTitleEl.textContent = view.title;
	stepTextEl.textContent = view.text;

	clear(stepBodyEl);
	if (view.step === 'mode') renderSetupMode(view);
	else if (view.step === 'model') renderSetupModel(view);
	else if (view.step === 'digest') renderSetupDigest(view);
	else renderSetupAccounts(view);
	if (view.muted) stepBodyEl.append(el('p', 'step-muted', view.muted));
	if (view.actions && view.actions.length > 0) renderSetupActions(view.actions);
	renderSetupFoot(view);
	// A step change removes the controls the reader was on, so move the focus to the new heading: the
	// focus rules in shared.css draw the ring there, and a keyboard or screen-reader pass starts the step
	// at its own text. Not on the first paint, where nothing was lost and a ring would be noise.
	if (previousStep !== null && previousStep !== view.step) stepTitleEl.focus();
	// Entering the model step must start detection: a fresh session answers the "looking for a runtime"
	// placeholder, and the step is otherwise stuck there (no probe ever ran). Trigger one detect when that
	// placeholder paints, and only once per session (setupDetectStarted), so navigation does not re-probe.
	if (view.step === 'model' && view.pill === 'looking for a runtime' && !setupDetectStarted) {
		setupDetectStarted = true;
		void api.setup('detect', { url: setupAddress }).then(applySetupResult);
	}
}

// accounts: the one step with nothing pre-filled. The add form reuses the field/button components; the signed-
// in note main returns (never a name list) says what already passed; Continue waits until one account signed in.
function renderSetupAccounts(view) {
	const form = el('form', 'accounts-form');
	form.noValidate = true;
	form.addEventListener('submit', (event) => event.preventDefault());
	const email = setupFormInput('email', 'email', { type: 'email', autocomplete: 'off', placeholder: 'you@example.com' });
	const pass = setupFormInput('password', 'password', { type: 'password', autocomplete: 'current-password' }, 'If your provider uses app passwords, paste one here.');
	form.append(email.wrap, pass.wrap);
	const row = el('div', 'field-row');
	const host = setupFormInput('host', 'IMAP server', { type: 'text', autocomplete: 'off' }, 'Found from your address.');
	const port = setupFormInput('port', 'port', { type: 'text', autocomplete: 'off', value: '993', inputmode: 'numeric' });
	host.wrap.classList.add('grow');
	row.append(host.wrap, port.wrap);
	form.append(row);
	const add = el('button', 'btn primary');
	add.type = 'button';
	add.append(icon('plus', 18));
	add.append(el('span', '', 'add account'));
	add.addEventListener('click', () => {
		void api.setup('accounts', readSetupForm(form)).then(applySetupResult);
	});
	form.append(add);
	stepBodyEl.append(form);
	if (view.note) stepBodyEl.append(el('p', 'setup-note', view.note));
}

function setupFormInput(id, label, attrs, helper) {
	const wrap = el('div', 'field');
	const labelEl = el('label', '', label);
	labelEl.htmlFor = id;
	const input = el('input');
	input.id = id;
	for (const [k, v] of Object.entries(attrs)) input.setAttribute(k, String(v));
	wrap.append(labelEl, input);
	if (helper) {
		const note = el('p', 'helper', helper);
		note.id = id + '-help';
		input.setAttribute('aria-describedby', note.id);
		wrap.append(note);
	}
	return { wrap, input };
}

function readSetupForm(form) {
	const val = (id) => {
		const node = form.querySelector('#' + id);
		return node ? node.value.trim() : '';
	};
	const passNode = form.querySelector('#password');
	return { address: val('email'), password: passNode ? passNode.value : '', host: val('host'), port: val('port') === '' ? undefined : Number(val('port')) };
}

// mode: one segmented control (main's options/selected), the sentence and the recommended note. Clicking a
// segment keeps the choice local; Continue submits it (finding 2: the preselected choice must still be
// applied on Continue, and a clicked choice is what gets written).
function renderSetupMode(view) {
	stepBodyEl.append(el('p', 'panel-text', view.body || ''));
	stepBodyEl.append(setupSegment('mode', view, (value) => {
		setupChosenMode = value;
	}));
}

// A segmented radio control from the view's options/selected, used by the mode and model steps. A click
// updates the selection locally (the checked state follows the clicked option and, via onChoose, the page's
// retained value); it does NOT run an engine op by itself. The write is submitted on Continue, so a click is
// a choice and Continue is the commit.
function setupSegment(ariaLabel, view, onChoose) {
	const seg = el('div', 'seg');
	seg.setAttribute('role', 'radiogroup');
	seg.setAttribute('aria-label', ariaLabel);
	const radios = [];
	for (const option of view.options || []) {
		const b = el('button');
		b.type = 'button';
		b.setAttribute('role', 'radio');
		b.setAttribute('aria-checked', String(option.value === view.selected));
		b.append(el('span', '', option.label));
		b.addEventListener('click', () => {
			if (onChoose) onChoose(option.value);
			for (const r of radios) r.setAttribute('aria-checked', String(r === b));
		});
		radios.push(b);
		seg.append(b);
	}
	return seg;
}

// model: the shared step. A live status panel holds the pill, the engine's sentence, a download bar, the note
// and any actions; then, when installed models exist, a chooser, then the runtime address field.
function renderSetupModel(view) {
	const panel = el('div', 'model-panel');
	panel.setAttribute('role', 'status');
	panel.setAttribute('aria-live', 'polite');
	if (view.pill) panel.append(pill(view.tone, view.pill));
	panel.append(el('p', 'panel-text', view.body || ''));
	if (view.progress) {
		// The bar is percent-based: the maximum stays 100 and the fill takes the same clamped percent, so a
		// partial download reads as partial (finding 10), never as complete.
		const now = Math.min(100, Math.max(0, Math.round(view.progress.pct) || 0));
		const bar = el('div', 'progress');
		bar.setAttribute('role', 'progressbar');
		bar.setAttribute('aria-label', view.progress.label || 'downloading');
		bar.setAttribute('aria-valuemin', '0');
		bar.setAttribute('aria-valuemax', '100');
		bar.setAttribute('aria-valuenow', String(now));
		const fill = el('div', 'progress-fill');
		fill.style.setProperty('--fill', `${now}%`);
		bar.append(fill);
		panel.append(bar);
		panel.append(el('span', 'bar-meta', `${view.progress.value} of ${view.progress.max} GB · ${now}%`));
	}
	if (view.note) panel.append(el('p', 'panel-note', view.note));
	stepBodyEl.append(panel);
	if (view.options && view.options.length > 0) {
		const choice = el('div', 'model-choice');
		choice.append(el('span', 'chooser-label', 'model'));
		choice.append(
			setupSegment('model', view, (value) => {
				setupChosenModel = value;
			}),
		);
		stepBodyEl.append(choice);
	}
	for (const field of view.fields || []) {
		const node = setupField(field);
		// The runtime address the user types feeds detect/pull/save: read it live into setupAddress and
		// re-prefill it, so a repaint during a download or a recheck does not lose what was entered.
		if (field.kind !== 'switch') {
			const input = node.querySelector ? node.querySelector('input') : null;
			if (input) {
				if (setupAddress !== '') input.value = setupAddress;
				input.addEventListener('input', () => {
					setupAddress = input.value.trim();
				});
			}
		}
		stepBodyEl.append(node);
	}
}

// digest and notifications: switch rows split by 1px lines, a send-at field, then the two notification switches
// the board added so a skip-setup install can turn them on from settings later.
function renderSetupDigest(view) {
	// Seed the retained values from the view first, so controls the user leaves alone still send the values
	// main showed; then bind each control so a change updates the retained value Continue will submit.
	const byLabel = (label) => (view.fields || []).find((f) => f.label === label);
	setupDigestEnabled = byLabel('daily digest')?.checked ?? true;
	setupDigestTime = byLabel('send at')?.value ?? '';
	setupNotifyReply = byLabel('mail that needs a reply')?.checked ?? true;
	setupNotifyOffline = byLabel('connection problems')?.checked ?? true;
	for (const field of view.fields || []) {
		const node = setupField(field);
		const input = node.querySelector ? node.querySelector('input') : null;
		if (input) {
			if (field.label === 'daily digest') input.addEventListener('change', () => (setupDigestEnabled = input.checked));
			else if (field.label === 'send at') input.addEventListener('input', () => (setupDigestTime = input.value.trim()));
			else if (field.label === 'mail that needs a reply') input.addEventListener('change', () => (setupNotifyReply = input.checked));
			else if (field.label === 'connection problems') input.addEventListener('change', () => (setupNotifyOffline = input.checked));
		}
		stepBodyEl.append(node);
	}
}

// Action buttons (install Ollama, check again, cancel download, try again, download …). Each label maps to a
// fixed op; nothing the page typed becomes a flag (main builds the argv).
function renderSetupActions(actions) {
	const row = el('div', 'btns');
	for (const action of actions) {
		const b = el('button', 'btn ' + (action.variant === 'primary' ? 'primary' : action.variant === 'secondary' ? 'secondary' : 'ghost'));
		b.type = 'button';
		if (action.glyph && SETUP_SPRITE.includes(action.glyph)) b.append(icon(action.glyph, 18));
		b.append(el('span', '', action.label));
		b.addEventListener('click', () => setupAction(action.label));
		row.append(b);
	}
	stepBodyEl.append(row);
}

// The model step's buttons, mapped to one fixed op each (a label never becomes a flag: main builds the
// argv). Named for its inputs so the node test runs the real click path against a fake setup().
// "use another model" is its own op, not another plain probe: repeating the probe re-answers the
// reachable shared block and repaints the same shared screen, so repeated clicks changed nothing
// (round-3 finding). The new op makes main record the session's choice to stop using the shared preset,
// and the next view is the ordinary runtime probe with the model chooser. Nothing is written to the
// shared file by that op; only a later save replaces it.
async function setupModelAction(setup, label, url) {
	if (/^download /.test(label)) return await setup('pull', { model: label.slice('download '.length).trim(), url });
	if (label === 'install Ollama') return await setup('open', {});
	if (label === 'use another model') return await setup('useAnotherModel', { url });
	if (label === 'check again') return await setup('detect', { url });
	if (label === 'try again') return await setup('modelRetry', { url });
	return null;
}

// Continue on a model step that shows a chooser: save the model the user clicked, else main's
// preselection, together with the typed runtime address. Named for its inputs so the node test drives
// the real save path (round-3 finding: shared → use another → select → save must reach one save op).
async function setupModelSave(setup, chosen, selected, url) {
	return await setup('save', { model: chosen || selected || '', url });
}

function setupAction(label) {
	if (label === 'cancel download') return void api.setup('cancelDownload', {}).then(applySetupResult);
	if (label === 'add another account') return void renderSetupAccounts(setupCurrent);
	void setupModelAction((op, fields) => api.setup(op, fields), label, setupAddress).then(applySetupResult);
}

function enterSetup() {
	setupActive = true;
	if (panesEl) panesEl.hidden = true;
	setupEl.hidden = false;
}

function endSetup() {
	setupActive = false;
	setupModelSaved = false;
	setupEl.hidden = true;
	if (panesEl) panesEl.hidden = false;
}

// The footer buttons persist across steps, so their click handlers are attached once; they read the current view.
backBtn.addEventListener('click', () => void api.setup('back', {}).then(applySetupResult));
nextBtn.addEventListener('click', () => setupContinue());

// Ask main for the step it is on. A first run answers a view (enter setup); an install that already has accounts
// or a broken config answers idle, and the normal panes this renderer already painted stay. The panes' 5 s poll
// repaints the now-visible window after "start triage" ends setup.
function setupBoot() {
	void Promise.resolve(api.setup('view')).then((res) => {
		if (res && res.kind === 'view') {
			enterSetup();
			paintSetup(res.view);
		}
	});
}

render();
refresh();
loadSettings();
setupBoot();
setInterval(() => {
	if (document.visibilityState === 'visible') refresh();
}, REFRESH_MS);

// While the model step is visible, keep its state current: a "no runtime found" step re-probes every three
// seconds (the design's re-check), and a running download refreshes from main's pull progress until it
// completes. Only while on the model step and the window is visible, so a hidden page never drives the engine.
setInterval(() => {
	if (!setupActive || !setupCurrent || setupCurrent.step !== 'model') return;
	if (document.visibilityState !== 'visible') return;
	if (setupCurrent.pill === 'no runtime found') void api.setup('detect', { url: setupAddress }).then(applySetupResult);
	else if (setupCurrent.pill === 'downloading model') void api.setup('view', { step: 'model' }).then(applySetupResult);
}, 3_000);
