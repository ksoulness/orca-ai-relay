// One turn-scoped limit card, read from a page that refuses an answer instead of
// producing one.
//
// This file is a single JavaScript *expression*. The tracked module writes one
// destination's `observe.quota.classifier` at it and passes the result to
// `orca eval --expression`; the two quoted tokens below are replaced with that
// destination's own selectors before it is ever sent to a page.
//
// Why it is separate from the read expression, and why it is this narrow:
//
//   * Measured on a real page: after a confirmed unique send, the newest
//     assistant answer held, instead of an answer, an explicit limit card - a
//     `div` with `role="button"`, no `data-testid` and no class hint, whose own
//     text begins with `Error`, names a narrow third-party usage limit, and
//     states when it resets. The scheduled ticks kept reading "no answer" and so
//     kept waiting, and a human had to close the request by hand.
//   * The same page still shows older cards. A page-wide scan therefore reports
//     a limit that is not the one in force, so this file looks at exactly one
//     element: the newest answer container the destination names. An older card
//     in an older turn is never seen, because it is never read.
//   * A loose match for "limit" would fire on an ordinary answer that mentions
//     the word. So a card must satisfy every one of these at once: it must be a
//     button-ish element *inside* that one answer, its own text must start with
//     the page's error label, and it must carry the limit wording *and* the
//     word the page uses for exhaustion.
//   * The card's own text is never returned. Only its kind, and - when the page
//     labels them - the model and the reset window, both length-capped and
//     stripped of anything that looks like an address or a URL. A global banner
//     is read only to corroborate those two fields, and only after a card
//     matched inside our own answer.
//
// The module decides whether a card it receives belongs to the request's own
// anchored turn; this file only says where the card is and what it says.

(() => {
    'use strict';

    const ANSWER_SELECTOR = '__ANSWER_SELECTOR__';
    const BANNER_SELECTOR = '__BANNER_SELECTOR__';

    const MAX_CARD_CHARS = 400;
    const MAX_FIELD_CHARS = 48;

    const out = {
        present: false,
        kind: '',
        model: '',
        resetIn: '',
        index: null,
        answers: 0,
        scope: 'newest_answer',
        reason: ''
    };

    const usable = value => typeof value === 'string' && value !== '' && value.indexOf('__') !== 0;

    const textOf = el => {
        try { return String(el.innerText || '').trim(); }
        catch (e) { return ''; }
    };

    // A captured field is a fact about the limit, never the conversation: one
    // line, no address, no link, capped.
    const clean = value => {
        let text = String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim();
        if (text === '' || text.length > MAX_FIELD_CHARS) { return ''; }
        if (text.indexOf('@') >= 0 || /https?:/i.test(text) || /\bwww\./i.test(text)) { return ''; }
        return text;
    };

    if (!usable(ANSWER_SELECTOR)) {
        out.reason = 'no_answer_selector';
        return JSON.stringify(out);
    }

    let answers = [];
    try { answers = Array.from(document.querySelectorAll(ANSWER_SELECTOR)); }
    catch (e) {
        out.reason = 'unusable_answer_selector';
        return JSON.stringify(out);
    }
    out.answers = answers.length;
    if (answers.length === 0) {
        out.reason = 'no_answer_container';
        return JSON.stringify(out);
    }

    // Exactly one element: the newest answer. Nothing else on the page is read.
    const answerEl = answers[answers.length - 1];
    out.index = answers.length - 1;
    if (!answerEl || typeof answerEl.querySelectorAll !== 'function') {
        out.reason = 'unreadable_answer_container';
        return JSON.stringify(out);
    }

    // The page's own label for a failed turn, its own exhaustion wording, and
    // the phrase that names the limit. All three, inside one button-ish card.
    const startsWithErrorLabel = text => /^\s*error\b/i.test(text);
    const namesThirdPartyLimit = text => /third[-\s]?party/i.test(text) && /limit|quota/i.test(text) && /reached|exhausted|used\s+up/i.test(text);

    const cardOf = element => {
        let candidates = [];
        try { candidates = Array.from(element.querySelectorAll('[role="button"], [role="alert"], [role="alertdialog"]')); }
        catch (e) { candidates = []; }
        for (const candidate of candidates) {
            const text = textOf(candidate);
            if (text === '' || text.length > MAX_CARD_CHARS) { continue; }
            if (!startsWithErrorLabel(text)) { continue; }
            if (!namesThirdPartyLimit(text)) { continue; }
            return { text: text };
        }
        return null;
    };

    const card = cardOf(answerEl);
    if (!card) {
        out.reason = 'no_card_in_newest_answer';
        return JSON.stringify(out);
    }

    out.present = true;
    out.kind = 'third_party_usage_limit';

    const labelled = (text, label) => {
        const match = text.match(new RegExp(label + '\\s*[:=\\-]\\s*([^\\n.;|]{1,' + MAX_FIELD_CHARS + '})', 'i'));
        return match ? clean(match[1]) : '';
    };
    const resetOf = text => {
        const match = text.match(/resets?\s+in\s+([^\n.;|]{1,40})/i) || text.match(/reset\s*(?:at|on)?\s*[:=\-]?\s*([^\n.;|]{1,40})/i);
        return match ? clean(match[1]) : '';
    };

    out.model = labelled(card.text, 'model');
    out.resetIn = resetOf(card.text);

    // A global banner may corroborate the two facts above, and nothing else: it
    // is only consulted once a card matched inside our own answer, and it can
    // only fill a field the card left empty.
    if (usable(BANNER_SELECTOR) && (out.model === '' || out.resetIn === '')) {
        let bannerText = '';
        try {
            const banners = Array.from(document.querySelectorAll(BANNER_SELECTOR));
            const newest = banners.length > 0 ? banners[banners.length - 1] : null;
            bannerText = newest ? textOf(newest) : '';
        }
        catch (e) { bannerText = ''; }
        if (bannerText !== '' && bannerText.length <= MAX_CARD_CHARS) {
            if (out.model === '') { out.model = labelled(bannerText, 'model'); }
            if (out.resetIn === '') { out.resetIn = resetOf(bannerText); }
        }
    }

    return JSON.stringify(out);
})()
