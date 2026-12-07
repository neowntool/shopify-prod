/**
 * NYVC Open Category emails: its own registration confirmation and video submission confirmation.
 * Open Category is for children who don't belong to a listed school: they pay the registration fee,
 * choose 1 book themselves (no neOwn order, no books delivered or returned) and submit a video before
 * the deadline. A separate file in the same Apps Script project as nyvc-registration.gs,
 * nyvc-confirmation-email.gs and nyvc-video-email.gs (it uses their helpers); those files never email
 * Open Category parents.
 *
 * Every 10 minutes it sends:
 *  1. Registration email: each "NYVC Open Category" row whose Payment Status is Paid (blank too, if the
 *     fee is ever turned off). "Paid (test)" and "Pending" rows are never emailed. Attaches the Open
 *     Category Parent Guide PDF. The video deadline is the "Last Date for Video" of the row's school in
 *     "Video Deadlines" (the school is "All schools", so the "All schools" row). Result in that tab's
 *     Email Status / Email Sent At (IST) / Email Error columns (added at the end on first run).
 *  2. Video email: each Open Category child's latest upload (Latest = Yes) in "Video Submissions",
 *     once per child (a re-upload gets "Already emailed"). Only uploads made after
 *     startOpenEmailSync is first run (saved as OPEN_EMAILS_SINCE). Result in the Video Submissions
 *     tab's Email Status columns, the same ones the NYVC video email uses for its own rows.
 * The "may be featured" line is shown only when Promo Consent is Yes.
 *
 * Email Status: Sent · Waiting for dates (registration email: video date not filled yet) ·
 *   Already emailed · No email · Failed (see Email Error; clear the status to try again) ·
 *   Sending (stopped mid-send; check contact@'s Sent folder before clearing) ·
 *   Skip (type it yourself: never email this row). Blank = not sent yet.
 *
 * Setup:
 *  1. Apps Script editor → Files → + → Script, name it "nyvc-open-emails", paste this file, save.
 *  2. Run sendTestOpenEmails. It emails YOU both emails for the first paid Open Category row
 *     (test payments count here), marked [TEST]. Nothing is written to the sheet.
 *  3. Script Properties → add OPEN_EMAILS = on.
 *  4. Run startOpenEmailSync once. To pause: stopOpenEmailSync, or set OPEN_EMAILS to off.
 * No new deployment is needed for this file: the timer runs the saved code, not the web app version.
 */

var OPEN_EMAIL = {
  whatsappGroup: 'https://chat.whatsapp.com/EQKeWHsQCA2Fykr2WcUt7V',
  books: 'https://cdn.shopify.com/s/files/1/0687/8557/0066/files/neown_young_voice_open_category_books_-_Title_and_Publisher.pdf?v=1796623430',
  guide: 'https://cdn.shopify.com/s/files/1/0687/8557/0066/files/Parent_Guide_-_Open_Category.pdf?v=1796633213',
  guideName: 'neOwn Young Voices Championship - Parent Guide.pdf',
  whatsapp: '+91 93244 55972',
  whatsappLink: 'https://wa.me/919324455972',
  contact: 'contact@neown.in',
  results: 'mid January 2027',
  finalists: 40
};

/** Run once: every 10 minutes, send the Open Category emails that are ready. */
function startOpenEmailSync() {
  stopOpenEmailSync();
  ScriptApp.newTrigger('openEmailSyncTick').timeBased().everyMinutes(10).create();
  var p = PropertiesService.getScriptProperties();
  if (!p.getProperty('OPEN_EMAILS_SINCE')) p.setProperty('OPEN_EMAILS_SINCE', Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd HH:mm:ss'));
  console.log('Open Category video uploads after ' + p.getProperty('OPEN_EMAILS_SINCE') + ' (IST) are emailed.');
  console.log('Open Category emails run every 10 minutes' + (openEmailsOn_() ? '.' : ', but OPEN_EMAILS is not "on" yet, so nothing is sent.'));
}
function stopOpenEmailSync() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'openEmailSyncTick') ScriptApp.deleteTrigger(t); });
}
function openEmailSyncTick() {
  if (!openEmailsOn_()) return;
  var lock = LockService.getDocumentLock(); // same lock as the NYVC video email: one writer on Video Submissions at a time
  if (!lock || !lock.tryLock(1000)) return;
  try { var r = syncOpenEmails_(Date.now()); if (r.sent || r.failed) console.log(JSON.stringify(r)); } finally { lock.releaseLock(); }
}

function openEmailsOn_() {
  return String(PropertiesService.getScriptProperties().getProperty('OPEN_EMAILS') || '').trim().toLowerCase() === 'on';
}

function openRegMap_(sheet) { return headerMap_(sheet, COLUMNS.concat(PAY_COLUMNS, EMAIL_COLUMNS)); }

/** Registered (paid) and not a test payment. */
function openRegistered_(r) {
  var p = String(r['Payment Status'] || '').trim();
  return !!r['Registration ID'] && (p === 'Paid' || p === '');
}

/** Run from the editor: emails YOU both emails for the first paid Open Category row. Nothing is written to the sheet. */
function sendTestOpenEmails() {
  var sheet = sheet_('open'), map = openRegMap_(sheet);
  var r = regRows_(sheet, map).filter(function (x) { return /^Paid/.test(String(x['Payment Status'] || '')); })[0];
  if (!r) throw new Error('No paid row in the Open Category tab yet.');
  var ctx = openEmailContext_(true);
  if (ctx.error) throw new Error(ctx.error);
  var reg = buildOpenRegEmail_(r, ctx);
  if (reg.missing) throw new Error('Fill ' + reg.missing + ' first.');
  var vid = buildOpenVideoEmail_({ 'Child Name': r['Child Name'], 'Promo Consent': 'Yes' }, r);
  if (vid.missing) throw new Error('Fill ' + vid.missing + ' first.');
  var me = Session.getEffectiveUser().getEmail();
  GmailApp.sendEmail(me, '[TEST] ' + reg.subject, reg.text, openMailOptions_(reg, ctx, true));
  GmailApp.sendEmail(me, '[TEST] ' + vid.subject, vid.text, openMailOptions_(vid, ctx, false));
  console.log('Both test emails for row ' + r.__row + ' sent to ' + me + ' from ' + (ctx.from || me));
}

/** Run from the editor: sends every Open Category email that is ready now. */
function sendAllOpenEmails() {
  if (!openEmailsOn_()) throw new Error('Set the OPEN_EMAILS script property to on first.');
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(5000)) throw new Error('Busy; try again in a minute.');
  try { console.log(JSON.stringify(syncOpenEmails_(Date.now()))); } finally { lock.releaseLock(); }
}

/** Both kinds until ~5 minutes after `started`. */
function syncOpenEmails_(started) {
  var out = { sent: 0, video_sent: 0, waiting_for_dates: 0, already_emailed: 0, failed: 0, no_email: 0 };
  var count = function (res, video) {
    var key = { 'Sent': video ? 'video_sent' : 'sent', 'Waiting for dates': 'waiting_for_dates', 'Failed': 'failed', 'No email': 'no_email' }[res];
    if (key) out[key]++;
  };
  var ctx = null, late = function () { return Date.now() - started > 5 * 60 * 1000; };

  // 1. Registration emails
  var sheet = sheet_('open'), map = openRegMap_(sheet), regs = regRows_(sheet, map), byId = {};
  for (var i = 0; i < regs.length; i++) {
    var r = regs[i], st = String(r['Email Status'] || '');
    if (!openRegistered_(r)) continue;
    byId[String(r['Registration ID'])] = r;
    if (late() || (st && st !== 'Waiting for dates')) continue;
    ctx = ctx || openEmailContext_(true);
    var res = sendOpenRegEmail_(sheet, map, r, ctx);
    count(res, false);
    if (res === 'Failed' && ctx.fatal) return out; // e.g. sender not set up: every row would fail the same way
  }

  // 2. Video emails
  var since = String(PropertiesService.getScriptProperties().getProperty('OPEN_EMAILS_SINCE') || '');
  if (!since) return out; // startOpenEmailSync not run yet
  var subs = submissionsSheet_(), smap = videoEmailMap_(subs), rows = regRows_(subs, smap);
  var emailed = {};
  rows.forEach(function (x) {
    var s = String(x['Email Status'] || '');
    if (s === 'Sent' || s === 'Sending') emailed[String(x['Registration ID'])] = true;
  });
  for (var j = 0; j < rows.length; j++) {
    if (late()) break;
    var u = rows[j], ust = String(u['Email Status'] || ''), id = String(u['Registration ID'] || '');
    var reg = byId[id];
    if (!reg || u['Latest'] !== 'Yes' || ust) continue; // not an Open Category child, an old upload, or done
    if (uploadedAt_(u['Uploaded At (IST)']) < since) continue; // before go-live: left alone
    if (emailed[id]) { setVideoEmailCells_(subs, smap, u.__row, 'Already emailed', ''); out.already_emailed++; continue; }
    ctx = ctx || openEmailContext_(true);
    var vres = sendOpenVideoEmail_(subs, smap, u, reg, ctx);
    if (vres === 'Sent') emailed[id] = true;
    count(vres, true);
    if (vres === 'Failed' && ctx.fatal) break;
  }
  return out;
}

function sendOpenRegEmail_(sheet, map, r, ctx) {
  var st = String(r['Email Status'] || '');
  var to = String(r['Email'] || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return setEmailCells_(sheet, map, r.__row, 'No email', 'No valid email address in the Email column.');
  var mail = buildOpenRegEmail_(r, ctx);
  if (mail.missing) {
    if (st !== 'Waiting for dates') setEmailCells_(sheet, map, r.__row, 'Waiting for dates', 'Fill ' + mail.missing + '.');
    return 'Waiting for dates';
  }
  return openSend_(to, mail, ctx, true, function (status, error, at) { return setEmailCells_(sheet, map, r.__row, status, error, at); });
}

function sendOpenVideoEmail_(sheet, map, u, reg, ctx) {
  var to = String(reg['Email'] || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return setVideoEmailCells_(sheet, map, u.__row, 'No email', 'No valid email address in the Open Category registration row.');
  var mail = buildOpenVideoEmail_(u, reg);
  if (mail.missing) return setVideoEmailCells_(sheet, map, u.__row, 'Failed', 'Fill ' + mail.missing + ' in the Open Category registration row, then clear this status.');
  return openSend_(to, mail, ctx, false, function (status, error, at) { return setVideoEmailCells_(sheet, map, u.__row, status, error, at); });
}

/** Marks Sending (saved first, so a crash can't send twice), sends, records the result. */
function openSend_(to, mail, ctx, attach, set) {
  if (ctx.error) { ctx.fatal = true; set('', ctx.error); return 'Failed'; } // status left blank: retried once fixed
  set('Sending', '');
  SpreadsheetApp.flush();
  try {
    GmailApp.sendEmail(to, mail.subject, mail.text, openMailOptions_(mail, ctx, attach));
  } catch (e) {
    return set('Failed', String(e.message || e).slice(0, 300));
  }
  return set('Sent', '', new Date());
}

/** Shared per run: the sender, the video dates and the Open Category Parent Guide PDF. */
function openEmailContext_(withGuide) {
  var ctx = { dates: schoolDates_(), from: '', error: '' };
  var want = (PropertiesService.getScriptProperties().getProperty('EMAIL_FROM') || 'contact@neown.in').trim().toLowerCase();
  var me = String(Session.getEffectiveUser().getEmail() || '').toLowerCase();
  if (want !== me) {
    var aliases = GmailApp.getAliases().map(function (a) { return String(a).toLowerCase(); });
    if (aliases.indexOf(want) === -1) ctx.error = want + ' is not a "Send mail as" address in the Gmail of ' + me + '. Add it there (Gmail → Settings → Accounts) or run the script from ' + want + '.';
    else ctx.from = want;
  }
  if (withGuide) {
    try { ctx.guide = openGuideBlob_(); } catch (e) { if (!ctx.error) ctx.error = String(e.message || e).slice(0, 300); }
  }
  return ctx;
}

/** The Open Category Parent Guide PDF, downloaded once and kept in Drive ("NYVC Open Category Parent Guide.pdf");
 *  downloaded again only when OPEN_EMAIL.guide changes. */
function openGuideBlob_() {
  var p = PropertiesService.getScriptProperties();
  var id = p.getProperty('OPEN_GUIDE_FILE_ID'), url = p.getProperty('OPEN_GUIDE_FILE_URL');
  if (id && url === OPEN_EMAIL.guide) {
    try { return DriveApp.getFileById(id).getBlob().setName(OPEN_EMAIL.guideName); } catch (e) {} // deleted: download again
  }
  var last = '';
  for (var i = 0; i < 3; i++) {
    if (i) Utilities.sleep(1500 * i);
    try {
      var res = UrlFetchApp.fetch(OPEN_EMAIL.guide, { muteHttpExceptions: true, followRedirects: true });
      var code = res.getResponseCode(), blob = res.getBlob();
      if (code === 200 && blob.getBytes().length > 1000) {
        blob.setName(OPEN_EMAIL.guideName).setContentType('application/pdf');
        var file = DriveApp.createFile(blob.copyBlob().setName('NYVC Open Category Parent Guide.pdf'));
        if (id) { try { DriveApp.getFileById(id).setTrashed(true); } catch (e) {} }
        p.setProperties({ OPEN_GUIDE_FILE_ID: file.getId(), OPEN_GUIDE_FILE_URL: OPEN_EMAIL.guide });
        return blob;
      }
      last = 'HTTP ' + code;
    } catch (e) {
      last = String(e.message || e);
    }
  }
  throw new Error('Could not download the Open Category Parent Guide PDF to attach (' + last + ').');
}

function openMailOptions_(mail, ctx, attach) {
  var o = { htmlBody: mail.html, name: 'Team neOwn' };
  if (attach) o.attachments = [ctx.guide];
  if (ctx.from) { o.from = ctx.from; o.replyTo = ctx.from; }
  return o;
}

function openStd_(r) { return 'Std ' + String(r['Standard'] || '').replace(/\D/g, ''); }

/** Registration email: { subject, text, html }, or { missing: 'what' }. */
function buildOpenRegEmail_(r, ctx) {
  var own = ctx.dates[normName_(r['School'])] || {}, all = ctx.dates['all schools'] || {};
  var video = own.video || all.video;
  var cat = categoryOf_(r['Standard']);
  if (!cat) return { missing: 'a Standard between 3 and 8 (Category A/B/C) in the Open Category tab' };
  if (!video) return { missing: '"' + VIDEO_DATE_HEADING + '" for "All schools" in the Video Deadlines tab' };

  var child = String(r['Child Name'] || '').trim();
  var parent = String(r['Parent / Guardian Name'] || '').trim();
  var std = openStd_(r), prompts = EMAIL.prompts[cat];
  var subject = child + ' is registered for the neOwn Young Voices Championship!';
  var text = [
    'Hi ' + parent + ',', '',
    'Welcome aboard! ' + child + ' (' + std + ') is now registered for the neOwn Young Voices Championship in Category ' + cat + '.', '',
    'What to do now',
    '1. Join the official parents\' WhatsApp group: ' + OPEN_EMAIL.whatsappGroup + '. All updates and clarifications are shared here.',
    '2. Choose 1 book from the list: ' + OPEN_EMAIL.books + '. Choose a book from the list and read it before video creation. You can choose a book you already have at home, or borrow one from your school library.',
    '3. Download your category prompts: ' + prompts + '. Your child will make the video on the book they chose, answering one prompt.',
    '4. Video guidelines: see the Parent Guide attached to this email for the video guidelines before submission.', '',
    'Video submission deadline: ' + longDate_(video), '',
    'The full step-by-step guide is attached as a PDF, including recording tips and what happens after you submit. Please read it carefully.',
    'Questions? WhatsApp us on ' + OPEN_EMAIL.whatsapp + '.', '',
    'Happy reading!', 'Team neOwn'
  ].join('\n');
  var html = openRegEmailHtml_({ parent: parent, child: child, std: std, cat: cat, prompts: prompts, video: video });
  return { subject: subject, text: text, html: html };
}

/** Video email for an upload row `u` of registration `reg`: { subject, text, html }, or { missing: 'what' }. */
function buildOpenVideoEmail_(u, reg) {
  var cat = categoryOf_(reg['Standard']);
  if (!cat) return { missing: 'a Standard between 3 and 8 (Category A/B/C)' };
  var child = String(u['Child Name'] || reg['Child Name'] || '').trim();
  var consent = String(u['Promo Consent'] || '') === 'Yes';
  var subject = 'We\'ve received ' + child + '\'s video!';
  var text = [
    'Dear Parent,', '',
    'Thank you! We\'ve received ' + child + '\'s video for the neOwn Young Voices Championship (Category ' + cat + ').', '',
    'What happens next',
    '- Judging: Independent judges will review all videos from each school in the next few weeks.',
    '- Results: All results will be announced by ' + OPEN_EMAIL.results + ' on our website and Instagram, and finalists will also receive an email with the result.',
    '- If selected: ' + child + ' will be one of ' + OPEN_EMAIL.finalists + ' finalists in their category. They\'ll get free online certified training by IvySpires, official partners of Harvard Debate Council, and a place at the Grand Finale (to be held in Mumbai).', '',
    'Please note: If you live outside Mumbai, and you are selected for the finale you will have to arrange your own travel and accommodation to participate in it.',
    consent ? 'As agreed at submission, your child\'s video may be featured on neOwn\'s official website and social media channels.' : null, '',
    'We loved having ' + child + ' take part. Reading with purpose and speaking with confidence is exactly what this championship celebrates.', '',
    'Warmly,', 'Team neOwn',
    'WhatsApp: ' + OPEN_EMAIL.whatsapp + ' | ' + OPEN_EMAIL.contact
  ].filter(function (l) { return l !== null; }).join('\n');
  var html = openVideoEmailHtml_({ child: child, std: openStd_(reg), cat: cat, consent: consent });
  return { subject: subject, text: text, html: html };
}

/* ---------- HTML (same look as the NYVC emails: tables and inline styles only) ---------- */

var OPEN_STYLE = { P: '#6730ef', P10: '#efeaff', PINK: '#ff2fac', INK: '#2b2340', MUTED: '#6a6a7a', LINE: '#ece8f7',
  font: "font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;" };

function openPiece_(kind, a, b, c, d) {
  var S = OPEN_STYLE, font = S.font;
  if (kind === 'btn') { // href, label, bg
    return '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="display:inline-table;margin:10px 8px 0 0;"><tr>' +
      '<td style="border-radius:999px;background:' + c + ';"><a href="' + esc_(a) + '" style="' + font + 'display:inline-block;padding:11px 20px;font-size:14px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:999px;">' + b + '</a></td>' +
      '</tr></table>';
  }
  if (kind === 'section') {
    return '<div style="' + font + 'font-size:12px;line-height:16px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:' + S.P + ';padding:0 0 14px;">' + a + '</div>';
  }
  if (kind === 'step') { // n, title, body, buttons
    return '<tr><td style="padding:0 0 22px;">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
        '<td width="40" valign="top" style="width:40px;">' +
          '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" valign="middle" width="30" height="30" style="width:30px;height:30px;border-radius:50%;background:' + S.PINK + ';' + font + 'font-size:15px;font-weight:800;color:#ffffff;">' + a + '</td></tr></table>' +
        '</td>' +
        '<td valign="top" style="' + font + '">' +
          '<div style="font-size:16px;line-height:22px;font-weight:700;color:' + S.INK + ';padding-top:4px;">' + b + '</div>' +
          '<div style="font-size:14px;line-height:21px;color:' + S.MUTED + ';padding-top:4px;">' + c + '</div>' +
          (d || '') +
        '</td></tr></table>' +
      '</td></tr>';
  }
  if (kind === 'item') { // icon, title, body, last
    return '<tr><td style="padding:0 0 ' + (d ? '6px' : '18px') + ';">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
        '<td width="44" valign="top" style="width:44px;">' +
          '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" valign="middle" width="32" height="32" style="width:32px;height:32px;border-radius:50%;background:' + S.P10 + ';' + font + 'font-size:16px;line-height:32px;">' + a + '</td></tr></table>' +
        '</td>' +
        '<td valign="top" style="' + font + '">' +
          '<div style="font-size:16px;line-height:22px;font-weight:700;color:' + S.INK + ';padding-top:4px;">' + b + '</div>' +
          '<div style="font-size:14px;line-height:21px;color:' + S.MUTED + ';padding-top:4px;">' + c + '</div>' +
        '</td></tr></table>' +
      '</td></tr>';
  }
  if (kind === 'card') { // label, child, std, cat
    return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 0;background:' + S.P10 + ';border-radius:16px;"><tr><td style="padding:20px 22px;">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
        '<td valign="middle" style="' + font + '">' +
          '<div style="font-size:12px;line-height:16px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:' + S.P + ';">' + a + '</div>' +
          '<div style="font-size:22px;line-height:28px;font-weight:800;color:' + S.INK + ';padding-top:4px;">' + esc_(b) + '</div>' +
          '<div style="font-size:14px;line-height:20px;color:' + S.MUTED + ';padding-top:2px;">' + esc_(c) + '</div>' +
        '</td>' +
        '<td valign="middle" align="right" width="84" style="width:84px;">' +
          '<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="right"><tr><td align="center" style="background:' + S.PINK + ';border-radius:14px;padding:8px 12px;' + font + 'color:#ffffff;">' +
            '<div style="font-size:10px;line-height:12px;font-weight:700;letter-spacing:1px;">CATEGORY</div>' +
            '<div style="font-size:28px;line-height:32px;font-weight:800;">' + d + '</div>' +
          '</td></tr></table>' +
        '</td></tr></table>' +
    '</td></tr></table>';
  }
  return '';
}

/** Page shell: preheader, header title, body rows, footer line. */
function openShell_(preheader, title, rows, footer) {
  var S = OPEN_STYLE, font = S.font;
  return asciiHtml_('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>' +
  '<body style="margin:0;padding:0;background:#f4f1fb;">' +
  '<div style="display:none;max-height:0;overflow:hidden;opacity:0;">' + preheader + '</div>' +
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f1fb;"><tr><td align="center" style="padding:24px 12px;">' +
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;">' +
  '<tr><td align="center" style="background:' + S.P + ';border-radius:20px 20px 0 0;padding:30px 24px 34px;">' +
    '<img src="' + EMAIL.logo + '" width="120" alt="neOwn" style="display:block;width:120px;height:auto;border:0;margin:0 auto 22px;">' +
    '<div style="' + font + 'font-size:13px;line-height:18px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#dceb5f;">Young Voices Championship</div>' +
    '<div style="' + font + 'font-size:30px;line-height:36px;font-weight:800;color:#ffffff;padding-top:8px;">' + title + '</div>' +
  '</td></tr>' +
  rows +
  '<tr><td align="center" style="padding:18px 12px 0;' + font + 'font-size:12px;line-height:18px;color:#9a94ad;">' + footer + '<br>' +
    '<a href="https://neown.in" style="color:#9a94ad;">neown.in</a>' +
  '</td></tr>' +
  '</table></td></tr></table></body></html>');
}

function openRegEmailHtml_(v) {
  var S = OPEN_STYLE, font = S.font, P = S.P, INK = S.INK, MUTED = S.MUTED, LINE = S.LINE;
  var p = v.video.split('-'), dt = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12);
  var day = Utilities.formatDate(dt, 'Asia/Kolkata', 'd'), mon = Utilities.formatDate(dt, 'Asia/Kolkata', 'MMM').toUpperCase();
  var full = Utilities.formatDate(dt, 'Asia/Kolkata', 'EEEE, d MMMM yyyy');
  var rows =
  '<tr><td style="background:#ffffff;padding:28px 28px 8px;">' +
    '<div style="' + font + 'font-size:16px;line-height:24px;color:' + INK + ';">Hi ' + esc_(v.parent) + ',</div>' +
    '<div style="' + font + 'font-size:15px;line-height:23px;color:' + MUTED + ';padding-top:8px;">Welcome aboard! ' + esc_(v.child) + ' is now registered for the neOwn Young Voices Championship in Category ' + v.cat + '.</div>' +
    openPiece_('card', 'Participant', v.child, v.std, v.cat) +
  '</td></tr>' +

  // Deadline
  '<tr><td style="background:#ffffff;padding:22px 28px 6px;">' +
    '<div style="border-top:1px solid ' + LINE + ';padding-top:24px;">' + openPiece_('section', 'Your key date') + '</div>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
      '<td width="58" valign="middle" style="width:58px;">' +
        '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="58"><tr><td align="center" style="background:' + P + ';border-radius:12px;padding:8px 0;' + font + 'color:#ffffff;">' +
          '<div style="font-size:22px;line-height:24px;font-weight:800;">' + day + '</div>' +
          '<div style="font-size:11px;line-height:14px;font-weight:700;letter-spacing:1px;">' + mon + '</div>' +
        '</td></tr></table>' +
      '</td>' +
      '<td valign="middle" style="padding-left:14px;' + font + '">' +
        '<div style="font-size:15px;line-height:20px;font-weight:700;color:' + INK + ';">Video submission deadline</div>' +
        '<div style="font-size:13px;line-height:18px;color:' + MUTED + ';">' + full + '</div>' +
      '</td></tr></table>' +
  '</td></tr>' +

  // Steps
  '<tr><td style="background:#ffffff;padding:22px 28px 4px;">' +
    '<div style="border-top:1px solid ' + LINE + ';padding-top:24px;">' + openPiece_('section', 'What to do now') + '</div>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' +
      openPiece_('step', 1, 'Join the parents\' WhatsApp group', 'All updates and clarifications are shared here.',
        openPiece_('btn', OPEN_EMAIL.whatsappGroup, 'Join WhatsApp group', '#25d366')) +
      openPiece_('step', 2, 'Choose 1 book from the list',
        'Choose a book from the list and read it before video creation. You can choose a book you already have at home, or borrow one from your school library.',
        openPiece_('btn', OPEN_EMAIL.books, 'Book list (PDF)', INK)) +
      openPiece_('step', 3, 'Download your category prompts', 'Your child will make the video on the book they chose, answering one prompt.',
        openPiece_('btn', v.prompts, 'Category ' + v.cat + ' prompts (PDF)', P)) +
      openPiece_('step', 4, 'Read the video guidelines', 'See the video guidelines in the Parent Guide attached to this email before you submit.',
        openPiece_('btn', OPEN_EMAIL.guide, 'Open the Parent Guide', S.PINK)) +
    '</table>' +
  '</td></tr>' +

  // Guide
  '<tr><td style="background:#ffffff;padding:0 28px 28px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#fff4fb;border-radius:14px;"><tr><td style="padding:16px 18px;' + font + 'font-size:14px;line-height:21px;color:' + INK + ';">' +
      '📎 <strong>The full step-by-step Parent Guide is attached</strong>, including recording tips and what happens after you submit. Please read it carefully.' +
    '</td></tr></table>' +
  '</td></tr>' +

  // Help + sign-off
  '<tr><td style="background:#ffffff;border-radius:0 0 20px 20px;padding:0 28px 30px;">' +
    '<div style="border-top:1px solid ' + LINE + ';padding-top:22px;' + font + 'font-size:14px;line-height:22px;color:' + MUTED + ';">' +
      'Questions? WhatsApp us on <a href="' + OPEN_EMAIL.whatsappLink + '" style="color:' + P + ';font-weight:700;text-decoration:none;">' + OPEN_EMAIL.whatsapp + '</a>' +
    '</div>' +
    '<div style="' + font + 'font-size:16px;line-height:24px;color:' + INK + ';padding-top:16px;">Happy reading!<br><strong>Team neOwn</strong></div>' +
  '</td></tr>';
  return openShell_(esc_(v.child) + ' is in, Category ' + v.cat + '. Your video deadline and 4 quick next steps inside.',
    'You\'re registered! 🎉', rows,
    'You\'re receiving this because you registered ' + esc_(v.child) + ' for the neOwn Young Voices Championship.');
}

function openVideoEmailHtml_(v) {
  var S = OPEN_STYLE, font = S.font, P = S.P, INK = S.INK, MUTED = S.MUTED, LINE = S.LINE;
  var child = esc_(v.child);
  var rows =
  '<tr><td style="background:#ffffff;padding:28px 28px 8px;">' +
    '<div style="' + font + 'font-size:16px;line-height:24px;color:' + INK + ';">Dear Parent,</div>' +
    '<div style="' + font + 'font-size:15px;line-height:23px;color:' + MUTED + ';padding-top:8px;">Thank you! We\'ve received ' + child + '\'s video for the neOwn Young Voices Championship.</div>' +
    openPiece_('card', 'Video submitted ✓', v.child, v.std, v.cat) +
  '</td></tr>' +

  '<tr><td style="background:#ffffff;padding:22px 28px 4px;">' +
    '<div style="border-top:1px solid ' + LINE + ';padding-top:24px;">' + openPiece_('section', 'What happens next') + '</div>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' +
      openPiece_('item', '⚖️', 'Judging', 'Independent judges will review all videos from each school in the next few weeks.') +
      openPiece_('item', '📣', 'Results', 'All results will be announced by <strong style="color:' + INK + ';">' + OPEN_EMAIL.results + '</strong> on our website and Instagram, and finalists will also receive an email with the result.') +
      openPiece_('item', '🏆', 'If selected', child + ' will be one of <strong style="color:' + INK + ';">' + OPEN_EMAIL.finalists + ' finalists</strong> in their category. They\'ll get free online certified training by IvySpires, official partners of Harvard Debate Council, and a place at the <strong style="color:' + INK + ';">Grand Finale</strong> (to be held in Mumbai).', true) +
    '</table>' +
  '</td></tr>' +

  // Please note
  '<tr><td style="background:#ffffff;padding:16px 28px 8px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px dashed ' + P + ';border-radius:16px;"><tr><td style="padding:14px 18px;' + font + 'font-size:14px;line-height:21px;color:' + INK + ';">' +
      '<strong style="color:' + S.PINK + ';">Please note:</strong> If you live outside Mumbai, and you are selected for the finale you will have to arrange your own travel and accommodation to participate in it.' +
    '</td></tr></table>' +
  '</td></tr>' +

  '<tr><td style="background:#ffffff;padding:14px 28px 4px;' + font + 'font-size:15px;line-height:23px;color:' + MUTED + ';">' +
    (v.consent ? '<div style="padding-bottom:12px;">As agreed at submission, your child\'s video may be featured on neOwn\'s official website and social media channels.</div>' : '') +
    '<div>We loved having ' + child + ' take part. Reading with purpose and speaking with confidence is exactly what this championship celebrates.</div>' +
  '</td></tr>' +

  '<tr><td style="background:#ffffff;border-radius:0 0 20px 20px;padding:18px 28px 30px;">' +
    '<div style="' + font + 'font-size:16px;line-height:24px;color:' + INK + ';">Warmly,<br><strong>Team neOwn</strong></div>' +
    '<div style="border-top:1px solid ' + LINE + ';margin-top:20px;padding-top:18px;' + font + 'font-size:14px;line-height:22px;color:' + MUTED + ';">' +
      'WhatsApp: <a href="' + OPEN_EMAIL.whatsappLink + '" style="color:' + P + ';font-weight:700;text-decoration:none;">' + OPEN_EMAIL.whatsapp + '</a>' +
      ' &nbsp;|&nbsp; <a href="mailto:' + OPEN_EMAIL.contact + '" style="color:' + P + ';font-weight:700;text-decoration:none;">' + OPEN_EMAIL.contact + '</a>' +
    '</div>' +
  '</td></tr>';
  return openShell_(child + '\'s video is in. Here\'s what happens next.', 'Video received! 🎬', rows,
    'You\'re receiving this because you submitted ' + child + '\'s video for the neOwn Young Voices Championship.');
}
