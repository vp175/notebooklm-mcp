/**
 * NotebookLM chat extraction with streaming-stability detection.
 *
 * Replaces the legacy `waitForLatestAnswer()` (issue #43). Old logic gated on
 * `div.thinking-message`, which Google removed; calls timed out even though
 * the answer was visible. New logic only relies on the answer container itself
 * and treats text as final once it has been *stable* across N consecutive
 * polls (default 3). That makes the wait robust to UI churn and Material-icon
 * leaks (`more_vert`, `more_horiz`, …) which would otherwise destabilise the
 * extracted text.
 *
 * Companion fixes:
 * - issue #14 / #27 — timeout is fully configurable per call
 * - issue #16    — bounded polls + sleep fallback to defuse zombie pages
 * - issue #28    — sanitisation strips UI-control labels before delivery
 */

import { log } from "../utils/logger.js";
import type { Page } from "patchright";
import { Selectors } from "./selectors.js";
import { isRecoverable, withPageTimeout } from "../browser/watchdog.js";
import { isGoogleLoginUrl } from "../config.js";
import { AuthRequiredError, RateLimitError, ToolError } from "../errors.js";
import { sleep } from "../utils/async.js";

/**
 * Loading-state phrases NotebookLM streams into the answer container before
 * the real response arrives. The stability detector would otherwise lock
 * onto these (they're "stable" while Gemini still thinks). Coverage spans
 * the eight major NotebookLM locales (EN, DE, FR, ES, PT, IT, NL, JA).
 */
const PLACEHOLDER_SNIPPETS = [
  // English
  "answer is being created",
  "answer is being generated",
  "creating answer",
  "generating answer",
  "getting the context",
  "getting the gist",
  "loading",
  "please wait",
  "looking for clues",
  "reading full chapters",
  "examining the specifics",
  "checking the scope",
  "opening your notes",
  "analyzing your files",
  "searching your docs",
  "scanning sources",
  "reviewing content",
  "processing request",
  "parsing the data",
  "gathering the facts",
  "thinking",
  "searching",
  // German
  "antwort wird erstellt",
  "antwort wird generiert",
  "wird erstellt",
  "wird generiert",
  "lädt",
  "wird geladen",
  "bitte warten",
  "quellen werden gescannt",
  "kontext wird abgerufen",
  "denke nach",
  // French
  "analyse en cours",
  "génération en cours",
  "réponse en cours",
  "chargement en cours",
  "veuillez patienter",
  "recherche en cours",
  // Spanish
  "generando respuesta",
  "creando respuesta",
  "cargando",
  "espere por favor",
  "buscando",
  "analizando",
  // Italian
  "generazione della risposta",
  "creazione della risposta",
  "caricamento",
  "attendere",
  "ricerca in corso",
  "analisi in corso",
  // Portuguese
  "gerando resposta",
  "criando resposta",
  "carregando",
  "por favor aguarde",
  "procurando",
  "analisando",
  // Dutch
  "antwoord wordt gegenereerd",
  "antwoord wordt gemaakt",
  "laden",
  "even geduld",
  "zoeken",
  "analyseren",
  // Japanese
  "回答を生成しています",
  "読み込み中",
  "お待ちください",
  "検索中",
  "分析中",
];

const ERROR_SNIPPETS = [
  // English
  "the system could not respond",
  "the system failed",
  "an error occurred",
  "try again later",
  // German
  "das system konnte keine antwort erstellen",
  "das system konnte nicht antworten",
  "es ist ein fehler aufgetreten",
  "versuche es später erneut",
  "versuchen sie es später erneut",
  // French
  "le système n'a pas pu répondre",
  "le système n'a pas réussi",
  "une erreur est survenue",
  "réessayez plus tard",
  // Spanish
  "el sistema no pudo responder",
  "ha ocurrido un error",
  "vuelve a intentarlo más tarde",
  "inténtalo de nuevo más tarde",
  // Italian
  "il sistema non è riuscito a rispondere",
  "si è verificato un errore",
  "riprova più tardi",
  // Portuguese
  "o sistema não pôde responder",
  "ocorreu um erro",
  "tente novamente mais tarde",
  // Dutch
  "het systeem kon niet reageren",
  "er is een fout opgetreden",
  "probeer het later opnieuw",
  // Japanese
  "システムが応答できませんでした",
  "エラーが発生しました",
  "後でもう一度お試しください",
];

const RATE_LIMIT_MESSAGES = [
  // English
  "daily discussion limit",
  "daily limit reached",
  "query limit reached",
  "rate limit exceeded",
  // German
  "tägliches diskussionslimit",
  "tageslimit erreicht",
  "ratenlimit überschritten",
  // French
  "vous avez atteint la limite quotidienne",
  "limite quotidienne de discussions",
  "limite quotidienne atteinte",
  // Spanish
  "límite diario alcanzado",
  "has alcanzado el límite diario",
  // Italian
  "limite giornaliero raggiunto",
  "hai raggiunto il limite giornaliero",
  // Portuguese
  "limite diário atingido",
  "você atingiu o limite diário",
  // Dutch
  "daglimiet bereikt",
  // Japanese
  "1日あたりの上限に達しました",
];

/**
 * Recognise a loading banner — and *only* a loading banner.
 *
 * WHY the shape test: the previous rule was `lower.includes(snippet)` over a
 * list containing ordinary words ("thinking", "searching", "loading",
 * "reviewing content", "gathering the facts"). Any genuine answer that merely
 * used one of those words was classified as a placeholder on every poll, so
 * `waitForStableAnswer` never accepted it and the call burned the full
 * 10-minute timeout before returning `null` ("no answer").
 *
 * A placeholder must now satisfy BOTH:
 *   (a) it is banner-shaped — short (< 200 chars) or carrying no
 *       sentence-ending punctuation; a real answer is long *and* punctuated;
 *   (b) a snippet is the whole trimmed text or opens it — never a substring
 *       buried mid-answer.
 * The legacy "short text ending in ..." rule is kept as an independent path.
 */
function isPlaceholder(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  // Short text ending with "..." is almost certainly a loading indicator;
  // real responses run well past 50 chars.
  if (trimmed.length < 50 && trimmed.endsWith("...")) return true;

  // (a) banner-shaped?
  const bannerShaped = trimmed.length < 200 || !/[.!?。！？]/.test(trimmed);
  if (!bannerShaped) return false;

  // (b) snippet at the start (leading glyphs/quotes — "⏳ Thinking…" — first
  // stripped) or as the entire text. A longer text that ends like a sentence
  // is an answer that happens to open with such a word ("Loading charges are
  // taxable at 18%."); banners end in nothing or an ellipsis.
  const lower = trimmed.toLowerCase().replace(/^[^\p{L}\p{N}]+/u, "");
  const bare = lower.replace(/[\s.…!。]+$/u, "");
  if (PLACEHOLDER_SNIPPETS.includes(bare)) return true;
  if (/[^.][.!?]$|[。！？]$/u.test(lower.replace(/[\s\d,]+$/u, ""))) return false;
  return PLACEHOLDER_SNIPPETS.some((s) => lower.startsWith(s));
}

/**
 * Is this text SHAPED like one of NotebookLM's own banners rather than an
 * answer that merely talks about errors?
 *
 * Same rule the placeholder check uses, and for the same reason: a bare
 * `includes()` over the whole answer misfires on real content. Ask a
 * troubleshooting notebook "what does the user see when the sync fails?" and
 * the answer legitimately contains "an error occurred … try again later"; ask
 * an API notebook about throttling and it contains "rate limit exceeded".
 * Without a shape gate those answers were THROWN as failures — and the
 * rate-limit one reached the caller as the 50-queries/day quota message,
 * advising the user to re-authenticate for no reason.
 */
function bannerShaped(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return trimmed.length < 200 || !/[.!?。！？]/.test(trimmed);
}

/** Strip leading glyphs/quotes so "⚠️ An error occurred" still matches. */
function bannerBody(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+/u, "");
}

/**
 * Match like `isPlaceholder`: the snippet must BE the text or OPEN it.
 *
 * `includes()` was still in here and subsumed the other two, so the length gate
 * was the only real guard and short real answers still tripped it — e.g. "The
 * guide says to wait a few minutes and try again later." (57 chars) was thrown
 * as a NotebookLM error, and "The API returns 429 when the rate limit exceeded
 * threshold is hit." was reported to the user as their daily quota.
 */
function bannerMatches(text: string, snippets: readonly string[]): boolean {
  if (!bannerShaped(text)) return false;
  const body = bannerBody(text);
  return snippets.some((s) => body === s || body.startsWith(s));
}

function isErrorMessage(text: string): boolean {
  return bannerMatches(text, ERROR_SNIPPETS);
}

/**
 * A quota banner in the chat. It must address the user or consist of little
 * more than the phrase itself: "Rate limit exceeded is returned with HTTP
 * status 429." is an answer about an API.
 */
function isRateLimitText(text: string): boolean {
  if (!bannerMatches(text, RATE_LIMIT_MESSAGES)) return false;
  const [sentence] = bannerBody(text).split(/[.!?\n。！？]/);
  return RATE_LIMIT_MESSAGES.some(
    (s) => sentence.startsWith(s) && sentence.length <= s.length + 25
  );
}

/**
 * Condense a NotebookLM banner into one bounded line for an Error message —
 * the raw banner can be multi-line and arbitrarily long, and it ends up in
 * the tool's user-facing `error` string.
 */
function banner(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 200 ? `${oneLine.slice(0, 199)}…` : oneLine;
}

/** The chat as it looked just before a question was submitted. */
export interface ChatBaseline {
  /**
   * How many answer containers existed. Growth past this count is the primary
   * signal that a new answer arrived, and the only thing that lets an answer
   * identical to an earlier one be accepted.
   */
  answerCount: number;
  /** Their texts, never to be mistaken for the new answer. */
  answers: string[];
  /** A limit notice that was already showing; it may be left over from earlier. */
  notice: string | null;
}

export interface AskOptions {
  /** The question text — used to skip echo lines that NotebookLM mirrors back. */
  question: string;
  baseline: ChatBaseline;
  /** Hard ceiling on the wait. */
  timeoutMs: number;
  pollIntervalMs?: number;
  /** How many consecutive identical polls count as "answer settled". Default 3. */
  stablePolls?: number;
  signal?: AbortSignal;
}

/**
 * Comparison key for "is this the same answer text?".
 *
 * Runs of whitespace are collapsed so that a prior answer NotebookLM
 * re-renders with cosmetically different wrapping still matches its snapshot
 * instead of looking like a brand-new turn.
 */
function answerKey(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Capture the chat before submitting a question. Texts are sanitised exactly
 * like the live candidates they are compared with.
 */
export async function readBaseline(page: Page): Promise<ChatBaseline> {
  // A failed read must not pass for an empty chat: every earlier answer would
  // then look new.
  const texts = await readAnswerTexts(page, true);
  return {
    answerCount: texts.length,
    answers: texts.filter(Boolean),
    notice: await findQuotaNotice(page),
  };
}

/**
 * Every answer container's sanitised text, in DOM order (empty ones included
 * as ""), read in ONE round trip.
 *
 * The count and the text must come from the same observation. When they came
 * from two separate reads the wait could see "a new container exists" while
 * still reading the PREVIOUS turn's text, and return that as the answer.
 *
 * Momentary extraction failures read as "nothing there" unless `strict`; a
 * dead page throws. A page that merely stalls is given a full minute: giving
 * up on it means losing the answer.
 */
async function readAnswerTexts(page: Page, strict = false): Promise<string[]> {
  try {
    const texts = await withPageTimeout(
      page.locator(Selectors.chat.answerText).evaluateAll(
        (elements, thinking) =>
          elements.map((element) => {
            let text = (element as HTMLElement).innerText;
            // The model's "Thoughts" are not part of its answer.
            for (const block of Array.from(element.querySelectorAll(thinking))) {
              const own = (block as HTMLElement).innerText.trim();
              const at = own ? text.indexOf(own) : -1;
              if (at >= 0) text = text.slice(0, at) + text.slice(at + own.length);
            }
            return text;
          }),
        Selectors.chat.thinking
      ),
      STALL_LIMIT_MS
    );
    return texts.map((t) => sanitizeAnswer(t));
  } catch (error) {
    if (strict || isRecoverable(error)) throw error;
    return [];
  }
}

/**
 * How many answer containers come before the latest appearance of `question`
 * in the conversation, or null when the page does not show it.
 *
 * NotebookLM repeats the question above its answer. Whatever precedes it is
 * history, even if it was loaded after the question was sent.
 */
async function countAnswersBefore(page: Page, question: string): Promise<number | null> {
  return withPageTimeout(
    page.evaluate(
      ({ container, wanted }) => {
        // No named helper functions in here: some bundlers wrap those in a
        // call that does not exist inside the page.
        const answers = Array.from(document.querySelectorAll(container));
        let echo: Element | null = null;
        for (const el of Array.from(document.body.querySelectorAll("*"))) {
          // Length first: it rules out nearly everything cheaply.
          if ((el.textContent?.length ?? 0) < wanted.length) continue;
          if (el.matches("script, style, textarea") || el.closest(container)) continue;
          if ((el.textContent ?? "").replace(/\s+/g, " ").trim() === wanted) echo = el;
        }
        const found = echo;
        if (!found) return null;
        return answers.filter(
          (a) => a.compareDocumentPosition(found) & Node.DOCUMENT_POSITION_FOLLOWING
        ).length;
      },
      { container: Selectors.chat.answerContainer, wanted: answerKey(question) }
    ),
    STALL_LIMIT_MS
  ).catch((error) => {
    if (isRecoverable(error)) throw error;
    log.warning(`  ⚠️  Could not check which question the answer belongs to: ${error}`);
    return null;
  });
}

/** How many answer containers are on the page right now. */
export async function countAnswerContainers(page: Page): Promise<number> {
  return page.locator(Selectors.chat.answerContainer).count();
}

const STALL_LIMIT_MS = 60_000;

/** Where NotebookLM shows notices outside the conversation. */
const NOTICE_SELECTORS = [
  "[role='alert']",
  ".error-message",
  ".error-container",
  ".rate-limit-message",
  ".notification-error",
  ".alert-error",
  ".toast-error",
].join(", ");

const QUOTA_NOTICE_PATTERNS: readonly RegExp[] = [
  /\b(reached|exceeded|hit|used up)\b.{0,40}\b(limit|quota)\b/i,
  /\b(limit|quota) (has been |was |is )?(reached|exceeded)\b/i,
  /\bquota\b.{0,20}\b(reached|exceeded|exhausted)\b/i,
  /too many requests/i,
];

/**
 * A quota notice shown outside the conversation (toast, banner, or text beside
 * a disabled input), or null. Only meaningful while NO answer is arriving.
 */
export async function findQuotaNotice(page: Page): Promise<string | null> {
  const texts = await withPageTimeout(
    page.evaluate(
      ({ notices, input }) => {
        const visible = Array.from(document.querySelectorAll<HTMLElement>(notices)).filter(
          (el) => el.getClientRects().length > 0
        );
        const box = document.querySelector<HTMLTextAreaElement>(input);
        if (box?.disabled && box.parentElement) visible.push(box.parentElement);
        return visible.map((el) => el.innerText);
      },
      { notices: NOTICE_SELECTORS, input: Selectors.chat.queryInput[0] }
    ),
    STALL_LIMIT_MS
  ).catch((error) => {
    if (isRecoverable(error)) throw error;
    return [] as string[];
  });
  const hit = texts.find((text) => {
    const lower = text.toLowerCase();
    return (
      RATE_LIMIT_MESSAGES.some((m) => lower.includes(m)) ||
      QUOTA_NOTICE_PATTERNS.some((re) => re.test(text))
    );
  });
  return hit === undefined ? null : banner(hit);
}

/**
 * The text that belongs to the turn after `baseline`, or null.
 *
 * Once a new container exists, ONLY containers past the baseline count: their
 * text is this turn's answer whatever it says. The longest wins, so neither a
 * suggestions block that paints first nor a still-empty container is taken for
 * the answer. Before that, the last text on the page counts if it is new.
 */
function pickCandidate(
  texts: readonly string[],
  baseline: ChatBaseline,
  known: ReadonlySet<string>
): string | null {
  if (texts.length > baseline.answerCount) {
    const own = texts.slice(baseline.answerCount);
    return own.reduce((best, t) => (t.length > best.length ? t : best), "") || null;
  }
  const last = texts.filter(Boolean).at(-1);
  return last && !known.has(answerKey(last)) ? last : null;
}

/**
 * Does this read like a completed text? A stream that pauses mid-sentence or
 * after "Here are the steps:" must be given longer than one that ends properly.
 */
function looksFinished(text: string): boolean {
  // Citation markers trail the final sentence as bare numbers.
  const body = text.replace(/[\s\d,]+$/u, "");
  return /[.!?…。！？)\]"'”’»]$/u.test(body);
}

const UNFINISHED_PATIENCE = 3;
const NOTICE_CHECK_MS = 3_000;
/** How long a notice that was there before the question is given the benefit of the doubt. */
const OLD_NOTICE_GRACE_MS = 20_000;

/**
 * Wait for this turn's answer to appear and stop changing.
 *
 * Returns the sanitised text, or `null` when time runs out. Throws when no
 * answer will come: a quota notice, an error NotebookLM shows in place of an
 * answer, a sign-out, an aborted `signal`, or a dead page.
 */
export async function waitForStableAnswer(page: Page, options: AskOptions): Promise<string | null> {
  const { timeoutMs, pollIntervalMs = 750, stablePolls = 3, signal } = options;
  let { baseline } = options;
  const echo = answerKey(options.question).toLowerCase();
  const known = new Set(baseline.answers.map(answerKey));

  const startedAt = Date.now();
  let nextNoticeCheck = startedAt + NOTICE_CHECK_MS;
  let lastSeen: string | null = null;
  let streak = 0;

  for (;;) {
    signal?.throwIfAborted();
    if (isGoogleLoginUrl(page.url())) {
      throw new AuthRequiredError("Google signed the browser out while the question was running");
    }

    const candidate = pickCandidate(await readAnswerTexts(page), baseline, known);
    const isAnswerText =
      candidate !== null &&
      answerKey(candidate).toLowerCase() !== echo &&
      !isPlaceholder(candidate);

    if (isAnswerText) {
      // Rate limit first: a quota banner often also says "try again later".
      if (isRateLimitText(candidate)) {
        throw new RateLimitError(`NotebookLM reported a usage limit: ${banner(candidate)}`);
      }
      if (isErrorMessage(candidate)) {
        throw new ToolError("OPERATION_FAILED", `NotebookLM answered: ${banner(candidate)}`, {
          retryable: true,
          nextStep: "Ask again once. If it repeats, rephrase the question or try later.",
        });
      }
      streak = candidate === lastSeen ? streak + 1 : 1;
      lastSeen = candidate;
      const needed = looksFinished(candidate) ? stablePolls : stablePolls * UNFINISHED_PATIENCE;
      if (streak >= needed) {
        const earlier = await countAnswersBefore(page, options.question);
        if (earlier === null || earlier <= baseline.answerCount) return candidate;
        // The chat history arrived late, and this came from it.
        baseline = { ...baseline, answerCount: earlier };
        lastSeen = null;
        streak = 0;
      }
    } else {
      lastSeen = null;
      streak = 0;
      if (Date.now() >= nextNoticeCheck) {
        nextNoticeCheck = Date.now() + NOTICE_CHECK_MS;
        const notice = await findQuotaNotice(page);
        const isOld = notice !== null && notice === baseline.notice;
        if (notice && (!isOld || Date.now() - startedAt >= OLD_NOTICE_GRACE_MS))
          throw new RateLimitError(`NotebookLM reported a usage limit: ${notice}`);
      }
    }

    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) return null;
    await sleep(Math.min(pollIntervalMs, Math.max(1, timeoutMs - elapsed)), signal);
  }
}

/**
 * Strip Material-icon labels (`more_vert`, `more_horiz`, …) and orphaned
 * citation markers that NotebookLM occasionally leaks into `innerText`.
 * Only isolated lines are removed — never inline content — so legitimate
 * answer prose with the same words ("more horizontal") is not touched.
 */
export function sanitizeAnswer(text: string): string {
  const lines = text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim());

  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;

    if (Selectors.uiControlLabels.has(line)) continue;

    // Drop lone digits or punctuation flanking a UI-control label
    // (typical citation-marker leak: ["1", "more_vert"]).
    const next = lines[i + 1] ?? "";
    const prev = lines[i - 1] ?? "";
    const nextIsControl = Selectors.uiControlLabels.has(next);
    const prevIsControl = Selectors.uiControlLabels.has(prev);
    if (/^\d+$/.test(line) && nextIsControl) continue;
    if (/^[.,;:!?]+$/.test(line) && (nextIsControl || prevIsControl)) continue;

    kept.push(line);
  }

  return kept
    .join("\n")
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .trim();
}
