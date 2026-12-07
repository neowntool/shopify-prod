/**
 * NYVC video submission confirmation email ("We've received {child}'s video!"). A separate file in the
 * same Apps Script project as nyvc-registration.gs and nyvc-confirmation-email.gs (it uses their helpers);
 * it doesn't change how registrations, uploads, orders or the registration email work.
 *
 * Covers the NYVC tab only: every upload lands in the "Video Submissions" tab, and the parent's email
 * is found by Registration ID in the NYVC tab. Uploads of NYVC Open Category children are left to
 * nyvc-open-emails.gs (their own email, no books to return).
 *
 * Every 10 minutes it looks at the latest upload of each child (Latest = Yes) and emails the parent from
 * EMAIL_FROM (default contact@neown.in). One email per child: a re-upload doesn't send another
 * ("Already emailed"). The result is written in the Video Submissions tab's Email Status /
 * Email Sent At (IST) / Email Error columns (added at the end on first run).
 *
 * Return date: the school's "Book delivery Date" in the "Video Deadlines" tab (or the "All schools" row)
 * + 30 days; if that falls on a Saturday or Sunday, the Monday after. Until it's filled the row waits.
 * The "may be featured" line is shown only when Promo Consent is Yes.
 * Only uploads made after startVideoEmailSync is first run are emailed (saved as VIDEO_EMAILS_SINCE);
 * earlier uploads are left alone. Clear that property to start counting again from the next run.
 *
 * Email Status: Sent · Waiting for dates · Already emailed (an earlier upload of this child was emailed) ·
 *   No email · Not found (Registration ID not in either registration tab) · Failed (see Email Error;
 *   clear the status to try again) · Sending (stopped mid-send; check contact@'s Sent folder before
 *   clearing) · Skip (type it yourself: never email this row). Blank = not sent yet.
 *
 * Setup:
 *  1. Apps Script editor → Files → + → Script, name it "nyvc-video-email", paste this file, save.
 *  2. Run sendTestVideoEmail. It emails YOU the email for the latest upload whose school has a
 *     Book delivery Date, marked [TEST].
 *  3. Script Properties → add VIDEO_EMAILS = on.
 *  4. Run startVideoEmailSync once. To pause: stopVideoEmailSync, or set VIDEO_EMAILS to off.
 * No new deployment is needed: the timer runs the saved code, not the web app version.
 */

var VIDEO_EMAIL_COLUMNS = ['Email Status', 'Email Sent At (IST)', 'Email Error'];
var DELIVERY_DATE_HEADING = 'Book delivery Date';
var RETURN_AFTER_DAYS = 30;
var VIDEO_EMAIL = {
  whatsapp: '+91 93244 55972',
  whatsappLink: 'https://wa.me/919324455972',
  contact: 'contact@neown.in',
  results: 'mid January 2027',
  finalists: 40
};

/** Run once: every 10 minutes, email the uploads that are ready. */
function startVideoEmailSync() {
  stopVideoEmailSync();
  ScriptApp.newTrigger('videoEmailSyncTick').timeBased().everyMinutes(10).create();
  var p = PropertiesService.getScriptProperties();
  if (!p.getProperty('VIDEO_EMAILS_SINCE')) p.setProperty('VIDEO_EMAILS_SINCE', Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd HH:mm:ss'));
  console.log('Uploads after ' + p.getProperty('VIDEO_EMAILS_SINCE') + ' (IST) are emailed.');
  console.log('Video emails run every 10 minutes' + (videoEmailsOn_() ? '.' : ', but VIDEO_EMAILS is not "on" yet, so nothing is sent.'));
}
function stopVideoEmailSync() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'videoEmailSyncTick') ScriptApp.deleteTrigger(t); });
}
function videoEmailSyncTick() {
  if (!videoEmailsOn_()) return;
  var lock = LockService.getDocumentLock(); // not the lock uploads or the registration email use
  if (!lock || !lock.tryLock(1000)) return;
  try { var r = syncVideoEmails_(Date.now()); if (r.sent || r.failed) console.log(JSON.stringify(r)); } finally { lock.releaseLock(); }
}

function videoEmailsOn_() {
  return String(PropertiesService.getScriptProperties().getProperty('VIDEO_EMAILS') || '').trim().toLowerCase() === 'on';
}

function videoEmailMap_(sheet) { return headerMap_(sheet, SUBMISSION_COLUMNS.concat(VIDEO_EMAIL_COLUMNS)); }

/** Run from the editor: sends the email for the first latest upload to YOU (not the parent). Nothing is written to the sheet. */
function sendTestVideoEmail() {
  var sheet = submissionsSheet_(), map = videoEmailMap_(sheet);
  var ctx = videoEmailContext_();
  if (ctx.error) throw new Error(ctx.error);
  var rows = regRows_(sheet, map).filter(function (x) { return x['Latest'] === 'Yes' && ctx.regs[String(x['Registration ID'])] && !ctx.open[String(x['Registration ID'])]; }).reverse();
  if (!rows.length) throw new Error('No uploads with a matching registration in the Video Submissions tab yet.');
  var r = null, mail = null;
  for (var i = 0; i < rows.length && !r; i++) {
    var m = buildVideoEmail_(rows[i], ctx.regs[String(rows[i]['Registration ID'])], ctx);
    if (!m.missing) { r = rows[i]; mail = m; }
  }
  if (!r) throw new Error('No upload\'s school has a "' + DELIVERY_DATE_HEADING + '" in the Video Deadlines tab yet.');
  var me = Session.getEffectiveUser().getEmail();
  GmailApp.sendEmail(me, '[TEST] ' + mail.subject, mail.text, videoMailOptions_(mail, ctx));
  console.log('Test video email for row ' + r.__row + ' sent to ' + me + ' from ' + (ctx.from || me));
}

/** Run from the editor: emails every upload that is ready now. */
function sendAllVideoEmails() {
  if (!videoEmailsOn_()) throw new Error('Set the VIDEO_EMAILS script property to on first.');
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(5000)) throw new Error('Busy; try again in a minute.');
  try { console.log(JSON.stringify(syncVideoEmails_(Date.now()))); } finally { lock.releaseLock(); }
}

/** Emails ready uploads until ~5 minutes after `started`. */
function syncVideoEmails_(started) {
  var out = { sent: 0, waiting_for_dates: 0, already_emailed: 0, failed: 0, no_email: 0, not_found: 0 };
  var sheet = submissionsSheet_(), map = videoEmailMap_(sheet), ctx = null;
  var rows = regRows_(sheet, map);
  var since = String(PropertiesService.getScriptProperties().getProperty('VIDEO_EMAILS_SINCE') || '');
  if (!since) return out; // startVideoEmailSync not run yet
  var emailed = {}; // Registration IDs already emailed (or being emailed)
  rows.forEach(function (r) {
    var st = String(r['Email Status'] || '');
    if (st === 'Sent' || st === 'Sending') emailed[String(r['Registration ID'])] = true;
  });
  for (var i = 0; i < rows.length; i++) {
    if (Date.now() - started > 5 * 60 * 1000) break;
    var r = rows[i], st = String(r['Email Status'] || ''), id = String(r['Registration ID'] || '');
    if (r['Latest'] !== 'Yes' || !id) continue;
    if (uploadedAt_(r['Uploaded At (IST)']) < since) continue; // before go-live: left alone
    if (st && st !== 'Waiting for dates') continue;
    ctx = ctx || videoEmailContext_();
    if (ctx.open[id]) continue; // Open Category child: nyvc-open-emails.gs sends that email
    if (emailed[id]) { setVideoEmailCells_(sheet, map, r.__row, 'Already emailed', ''); out.already_emailed++; continue; }
    var res = sendVideoConfirmation_(sheet, map, r, ctx);
    if (res === 'Sent') emailed[id] = true;
    var key = { 'Sent': 'sent', 'Waiting for dates': 'waiting_for_dates', 'Failed': 'failed', 'No email': 'no_email', 'Not found': 'not_found' }[res];
    if (key) out[key]++;
    if (res === 'Failed' && ctx.fatal) break; // e.g. sender not set up: every row would fail the same way
  }
  return out;
}

/** Sends one upload's email and records the result. Returns the Email Status written. */
function sendVideoConfirmation_(sheet, map, r, ctx) {
  var st = String(r['Email Status'] || '');
  var reg = ctx.regs[String(r['Registration ID'])];
  if (!reg) return setVideoEmailCells_(sheet, map, r.__row, 'Not found', 'Registration ID is not in the NYVC tab.');
  var to = String(reg['Email'] || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return setVideoEmailCells_(sheet, map, r.__row, 'No email', 'No valid email address in the registration row.');
  var mail = buildVideoEmail_(r, reg, ctx);
  if (mail.missing) {
    if (st !== 'Waiting for dates') setVideoEmailCells_(sheet, map, r.__row, 'Waiting for dates', 'Fill ' + mail.missing + ' for this school in the Video Deadlines tab.');
    return 'Waiting for dates';
  }
  if (ctx.error) { ctx.fatal = true; setVideoEmailCells_(sheet, map, r.__row, '', ctx.error); return 'Failed'; } // status left blank: retried once fixed
  setVideoEmailCells_(sheet, map, r.__row, 'Sending', '');
  SpreadsheetApp.flush(); // saved before sending, so a crash can't send it twice
  try {
    GmailApp.sendEmail(to, mail.subject, mail.text, videoMailOptions_(mail, ctx));
  } catch (e) {
    return setVideoEmailCells_(sheet, map, r.__row, 'Failed', String(e.message || e).slice(0, 300));
  }
  return setVideoEmailCells_(sheet, map, r.__row, 'Sent', '', new Date());
}

function setVideoEmailCells_(sheet, map, rowNo, status, error, at) {
  var v = { 'Email Status': status, 'Email Error': error };
  if (at) v['Email Sent At (IST)'] = at;
  setOrderCells_(sheet, map, rowNo, v);
  return status;
}

/** Shared per run: the sender, NYVC registrations by ID, Open Category IDs (skipped) and each school's return date. */
function videoEmailContext_() {
  var ctx = { from: '', error: '', regs: {}, open: {}, returns: returnDates_() };
  var want = (PropertiesService.getScriptProperties().getProperty('EMAIL_FROM') || 'contact@neown.in').trim().toLowerCase();
  var me = String(Session.getEffectiveUser().getEmail() || '').toLowerCase();
  if (want !== me) {
    var aliases = GmailApp.getAliases().map(function (a) { return String(a).toLowerCase(); });
    if (aliases.indexOf(want) === -1) ctx.error = want + ' is not a "Send mail as" address in the Gmail of ' + me + '. Add it there (Gmail → Settings → Accounts) or run the script from ' + want + '.';
    else ctx.from = want;
  }
  var main = sheet_('main'), open = sheet_('open');
  regRows_(main, regMap_(main)).forEach(function (r) {
    var id = String(r['Registration ID'] || '');
    if (id && !ctx.regs[id]) ctx.regs[id] = r;
  });
  regRows_(open, regMap_(open)).forEach(function (r) {
    var id = String(r['Registration ID'] || '');
    if (id && !ctx.regs[id]) ctx.open[id] = true;
  });
  return ctx;
}

function videoMailOptions_(mail, ctx) {
  var o = { htmlBody: mail.html, name: 'Team neOwn' };
  if (ctx.from) { o.from = ctx.from; o.replyTo = ctx.from; }
  return o;
}

/** Video Deadlines tab → { school: 'yyyy-MM-dd' } return date: Book delivery Date + 30 days, moved to
 *  Monday if it lands on a weekend. The column is found by heading, ignoring case and spaces. */
function returnDates_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(DEADLINES_SHEET);
  var out = {};
  if (!sheet || sheet.getLastRow() < 2) return out;
  var tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  var vals = sheet.getDataRange().getValues();
  var key = function (h) { return String(h).toLowerCase().replace(/\s+/g, ' ').trim(); };
  var head = vals[0].map(key);
  var sc = head.indexOf('school'), dc = head.indexOf(key(DELIVERY_DATE_HEADING));
  if (sc === -1 || dc === -1) return out;
  for (var i = 1; i < vals.length; i++) {
    var school = normName_(vals[i][sc]), iso = deadlineIso_(vals[i][dc], tz);
    if (school && iso) out[school] = returnDateFrom_(iso);
  }
  return out;
}

/** 'yyyy-MM-dd' delivery date → return date: + RETURN_AFTER_DAYS, Saturday/Sunday moved to the Monday after. */
function returnDateFrom_(iso) {
  var p = iso.split('-'), d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]) + RETURN_AFTER_DAYS));
  var wd = d.getUTCDay();
  if (wd === 6) d.setUTCDate(d.getUTCDate() + 2);
  if (wd === 0) d.setUTCDate(d.getUTCDate() + 1);
  return d.getUTCFullYear() + '-' + pad_(d.getUTCMonth() + 1) + '-' + pad_(d.getUTCDate());
}

/** "Uploaded At (IST)" cell → 'yyyy-MM-dd HH:mm:ss', so it compares with VIDEO_EMAILS_SINCE. */
function uploadedAt_(v) {
  if (v instanceof Date && !isNaN(v)) return Utilities.formatDate(v, 'Asia/Kolkata', 'yyyy-MM-dd HH:mm:ss');
  return String(v || '').trim();
}

/** { subject, text, html } for an upload row, or { missing: 'what' } when the return date or category is unknown. */
function buildVideoEmail_(r, reg, ctx) {
  var school = String(reg['School'] || r['School'] || '').trim();
  var ret = ctx.returns[normName_(school)] || ctx.returns['all schools'];
  var cat = categoryOf_(reg['Standard'] || r['Standard']);
  if (!cat) return { missing: 'a Standard between 3 and 8 (Category A/B/C)' };
  if (!ret) return { missing: '"' + DELIVERY_DATE_HEADING + '"' };

  var child = String(r['Child Name'] || reg['Child Name'] || '').trim();
  var consent = String(r['Promo Consent'] || '') === 'Yes';
  var returnBy = longDate_(ret);
  var subject = 'We\'ve received ' + child + '\'s video!';
  var finalLine = 'If selected: ' + child + ' will be one of ' + VIDEO_EMAIL.finalists + ' finalists in their category. They\'ll get free online certified training by IvySpires, official partners of Harvard Debate Council, and a place at the Grand Finale (to be held in Mumbai).';

  var text = [
    'Dear Parent,', '',
    'Thank you! We\'ve received ' + child + '\'s video for the neOwn Young Voices Championship (Category ' + cat + ', ' + school + ').', '',
    'What happens next',
    '- Judging: Independent judges will review all videos from each school in the next few weeks.',
    '- Results: All results will be announced by ' + VIDEO_EMAIL.results + ' on our website and Instagram, and finalists will also receive an email with the result.',
    '- ' + finalLine, '',
    'One last thing: Please return both books to ' + school + ' by ' + returnBy + '.',
    consent ? 'As agreed at submission, your child\'s video may be featured on neOwn\'s official website and social media channels.' : null, '',
    'We loved having ' + child + ' take part. Reading with purpose and speaking with confidence is exactly what this championship celebrates.', '',
    'Warmly,', 'Team neOwn',
    'WhatsApp: ' + VIDEO_EMAIL.whatsapp + ' | ' + VIDEO_EMAIL.contact
  ].filter(function (l) { return l !== null; }).join('\n');

  var html = videoEmailHtml_({ child: child, school: school, cat: cat, std: 'Std ' + String(reg['Standard'] || r['Standard'] || '').replace(/\D/g, ''),
    ret: ret, consent: consent });
  return { subject: subject, text: text, html: html };
}

/** Email HTML in the same style as the registration email: tables and inline styles only. */
function videoEmailHtml_(v) {
  var P = '#6730ef', P10 = '#efeaff', PINK = '#ff2fac', INK = '#2b2340', MUTED = '#6a6a7a', LINE = '#ece8f7';
  var font = "font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;";
  var child = esc_(v.child), school = esc_(v.school);
  var p = v.ret.split('-'), rd = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12);
  var day = Utilities.formatDate(rd, 'Asia/Kolkata', 'd'), mon = Utilities.formatDate(rd, 'Asia/Kolkata', 'MMM').toUpperCase();
  var full = Utilities.formatDate(rd, 'Asia/Kolkata', 'EEEE, d MMMM yyyy');
  var section = function (title) {
    return '<div style="' + font + 'font-size:12px;line-height:16px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:' + P + ';padding:0 0 14px;">' + title + '</div>';
  };
  var item = function (icon, title, body, last) {
    return '<tr><td style="padding:0 0 ' + (last ? '6px' : '18px') + ';">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
        '<td width="44" valign="top" style="width:44px;">' +
          '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" valign="middle" width="32" height="32" style="width:32px;height:32px;border-radius:50%;background:' + P10 + ';' + font + 'font-size:16px;line-height:32px;">' + icon + '</td></tr></table>' +
        '</td>' +
        '<td valign="top" style="' + font + '">' +
          '<div style="font-size:16px;line-height:22px;font-weight:700;color:' + INK + ';padding-top:4px;">' + title + '</div>' +
          '<div style="font-size:14px;line-height:21px;color:' + MUTED + ';padding-top:4px;">' + body + '</div>' +
        '</td></tr></table>' +
      '</td></tr>';
  };

  return asciiHtml_('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>' +
  '<body style="margin:0;padding:0;background:#f4f1fb;">' +
  '<div style="display:none;max-height:0;overflow:hidden;opacity:0;">' + child + '\'s video is in. What happens next, and one last thing to do.</div>' +
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f1fb;"><tr><td align="center" style="padding:24px 12px;">' +
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;">' +

  // Header
  '<tr><td align="center" style="background:' + P + ';border-radius:20px 20px 0 0;padding:30px 24px 34px;">' +
    '<img src="' + EMAIL.logo + '" width="120" alt="neOwn" style="display:block;width:120px;height:auto;border:0;margin:0 auto 22px;">' +
    '<div style="' + font + 'font-size:13px;line-height:18px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#dceb5f;">Young Voices Championship</div>' +
    '<div style="' + font + 'font-size:30px;line-height:36px;font-weight:800;color:#ffffff;padding-top:8px;">Video received! 🎬</div>' +
  '</td></tr>' +

  // Body
  '<tr><td style="background:#ffffff;padding:28px 28px 8px;">' +
    '<div style="' + font + 'font-size:16px;line-height:24px;color:' + INK + ';">Dear Parent,</div>' +
    '<div style="' + font + 'font-size:15px;line-height:23px;color:' + MUTED + ';padding-top:8px;">Thank you! We\'ve received ' + child + '\'s video for the neOwn Young Voices Championship.</div>' +

    // Child card
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 0;background:' + P10 + ';border-radius:16px;"><tr><td style="padding:20px 22px;">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
        '<td valign="middle" style="' + font + '">' +
          '<div style="font-size:12px;line-height:16px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:' + P + ';">Video submitted ✓</div>' +
          '<div style="font-size:22px;line-height:28px;font-weight:800;color:' + INK + ';padding-top:4px;">' + child + '</div>' +
          '<div style="font-size:14px;line-height:20px;color:' + MUTED + ';padding-top:2px;">' + esc_(v.std) + ' · ' + school + '</div>' +
        '</td>' +
        '<td valign="middle" align="right" width="84" style="width:84px;">' +
          '<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="right"><tr><td align="center" style="background:' + PINK + ';border-radius:14px;padding:8px 12px;' + font + 'color:#ffffff;">' +
            '<div style="font-size:10px;line-height:12px;font-weight:700;letter-spacing:1px;">CATEGORY</div>' +
            '<div style="font-size:28px;line-height:32px;font-weight:800;">' + v.cat + '</div>' +
          '</td></tr></table>' +
        '</td></tr></table>' +
    '</td></tr></table>' +
  '</td></tr>' +

  // What happens next
  '<tr><td style="background:#ffffff;padding:22px 28px 4px;">' +
    '<div style="border-top:1px solid ' + LINE + ';padding-top:24px;">' + section('What happens next') + '</div>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' +
      item('⚖️', 'Judging', 'Independent judges will review all videos from each school in the next few weeks.') +
      item('📣', 'Results', 'All results will be announced by <strong style="color:' + INK + ';">' + VIDEO_EMAIL.results + '</strong> on our website and Instagram, and finalists will also receive an email with the result.') +
      item('🏆', 'If selected', child + ' will be one of <strong style="color:' + INK + ';">' + VIDEO_EMAIL.finalists + ' finalists</strong> in their category. They\'ll get free online certified training by IvySpires, official partners of Harvard Debate Council, and a place at the <strong style="color:' + INK + ';">Grand Finale</strong> (to be held in Mumbai).', true) +
    '</table>' +
  '</td></tr>' +

  // Return the books
  '<tr><td style="background:#ffffff;padding:16px 28px 8px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px dashed ' + P + ';border-radius:16px;"><tr><td style="padding:16px 18px;">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
        '<td width="58" valign="middle" style="width:58px;">' +
          '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="58"><tr><td align="center" style="background:' + P + ';border-radius:12px;padding:8px 0;' + font + 'color:#ffffff;">' +
            '<div style="font-size:22px;line-height:24px;font-weight:800;">' + day + '</div>' +
            '<div style="font-size:11px;line-height:14px;font-weight:700;letter-spacing:1px;">' + mon + '</div>' +
          '</td></tr></table>' +
        '</td>' +
        '<td valign="middle" style="padding-left:14px;' + font + '">' +
          '<div style="font-size:12px;line-height:16px;font-weight:800;letter-spacing:1px;text-transform:uppercase;color:' + PINK + ';">One last thing</div>' +
          '<div style="font-size:15px;line-height:21px;font-weight:700;color:' + INK + ';padding-top:2px;">Please return both books to ' + school + '</div>' +
          '<div style="font-size:13px;line-height:18px;color:' + MUTED + ';">by ' + full + '</div>' +
        '</td></tr></table>' +
    '</td></tr></table>' +
  '</td></tr>' +

  // Consent + closing
  '<tr><td style="background:#ffffff;padding:14px 28px 4px;' + font + 'font-size:15px;line-height:23px;color:' + MUTED + ';">' +
    (v.consent ? '<div style="padding-bottom:12px;">As agreed at submission, your child\'s video may be featured on neOwn\'s official website and social media channels.</div>' : '') +
    '<div>We loved having ' + child + ' take part. Reading with purpose and speaking with confidence is exactly what this championship celebrates.</div>' +
  '</td></tr>' +

  // Sign-off
  '<tr><td style="background:#ffffff;border-radius:0 0 20px 20px;padding:18px 28px 30px;">' +
    '<div style="' + font + 'font-size:16px;line-height:24px;color:' + INK + ';">Warmly,<br><strong>Team neOwn</strong></div>' +
    '<div style="border-top:1px solid ' + LINE + ';margin-top:20px;padding-top:18px;' + font + 'font-size:14px;line-height:22px;color:' + MUTED + ';">' +
      'WhatsApp: <a href="' + VIDEO_EMAIL.whatsappLink + '" style="color:' + P + ';font-weight:700;text-decoration:none;">' + VIDEO_EMAIL.whatsapp + '</a>' +
      ' &nbsp;|&nbsp; <a href="mailto:' + VIDEO_EMAIL.contact + '" style="color:' + P + ';font-weight:700;text-decoration:none;">' + VIDEO_EMAIL.contact + '</a>' +
    '</div>' +
  '</td></tr>' +

  '<tr><td align="center" style="padding:18px 12px 0;' + font + 'font-size:12px;line-height:18px;color:#9a94ad;">' +
    'You\'re receiving this because you submitted ' + child + '\'s video for the neOwn Young Voices Championship.<br>' +
    '<a href="https://neown.in" style="color:#9a94ad;">neown.in</a>' +
  '</td></tr>' +

  '</table></td></tr></table></body></html>');
}
