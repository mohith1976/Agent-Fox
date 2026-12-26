import { Logger } from '@nestjs/common';
import { ExpenseWorkflowState, type ExpenseWorkflowStateType, WorkflowMode, IntentType } from './expense.state';
import { EXPENSE_CONFIG } from './expense.config';
import { EMPTY_USAGE, type LlmUsage } from '../../llm/azure-ai.service';
import { sumWantedBalances } from '../../llm/answer-generator.service';
import { normalizeModeLabel } from '../excel/excel.service';

/**
 * Expense Workflow Nodes
 * 
 * All node implementations for the expense workflow including:
 * - Classification
 * - Transaction parsing, validation, and writing
 * - Query interpretation and answer generation
 * - Recovery and error handling
 * 
 * IMPORTANT: Node implementations receive services via dependency injection
 * This file exports factory functions that create nodes with injected dependencies
 */

const logger = new Logger('ExpenseNodes');

/**
 * Create expense workflow nodes with injected dependencies
 * 
 * @param deps - Service dependencies
 * @returns Object containing all node functions
 */
export function createExpenseNodes(deps: {
  intentClassifier: any;
  transactionExtractor: any;
  editParser: any;
  queryInterpreter: any;
  answerGenerator: any;
  schemaValidator: any;
  toolExecutor: any;
  redis: any;
  flowTrackingService: any;
  /** agent_workflows.prompt from DB — injected into AnswerGenerator system prompt */
  workflowPrompt: string;
  /** tool_code strings from agent_workflows.toolsId — enforced in ToolExecutor calls */
  allowedToolCodes: string[];
}) {
  const {
    intentClassifier,
    transactionExtractor,
    editParser,
    queryInterpreter,
    answerGenerator,
    schemaValidator,
    toolExecutor,
    redis,
    flowTrackingService,
    workflowPrompt,
    allowedToolCodes,
  } = deps;

  return {
    // ========================================
    // CLASSIFICATION
    // ========================================

    classifyIntent: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log(`Classifying intent for message: "${state.message.substring(0, 50)}..."`);

      const result = await intentClassifier.classify(
        state.message,
        !!state.pendingBatch,
        (state.retrievedTransactions?.length || 0) > 0,
      );

      // Architecture §2.3.3: low-confidence classifications are UNKNOWN,
      // never acted on. Without this, gibberish classified 0.62 as
      // NEW_TRANSACTION enters extraction and gets presented for confirmation.
      const intent =
        result.confidence < EXPENSE_CONFIG.INTENT_CONFIDENCE_THRESHOLD
          ? 'UNKNOWN'
          : result.intent;
      if (intent !== result.intent) {
        logger.warn(
          `Classification confidence ${result.confidence} below threshold — forcing UNKNOWN (was ${result.intent})`,
        );
      }

      // Topic-switch divert lands here with the old waiting mode still set
      // (routeFromStart can only choose a node, not reset state). A diverted
      // clarification is ABANDONED: clear its context and drop to IDLE, or the
      // answered query leaves the old question armed and the NEXT message
      // resumes it ("cur" gets the stale mode question). A
      // PENDING_CONFIRMATION divert keeps batch + mode — only per-turn output
      // is cleared.
      const divertedFromClarification =
        state.workflowMode === WorkflowMode.AWAITING_CLARIFICATION;

      // Combinational split: validate the classifier's sub-requests (shape +
      // intent enum + non-empty text). Invalid → single-request fallback.
      // Past MAX_COMBO_SUBS, extra texts fold into the last sub (answered
      // jointly — never silently dropped) to bound per-turn fan-out.
      const VALID_SUB_INTENTS = [
        'NEW_TRANSACTION_BATCH',
        'ANALYTICAL_QUERY',
        'EDIT_OR_CONFIRM',
        'UNKNOWN',
      ];
      let subRequests: Array<{ text: string; intent: string }> | null = null;
      const rawSubs = Array.isArray(result.subRequests)
        ? result.subRequests.filter(
            (s: any) =>
              s &&
              typeof s.text === 'string' &&
              s.text.trim() !== '' &&
              VALID_SUB_INTENTS.includes(s.intent),
          )
        : [];
      if (rawSubs.length > 1) {
        const capped = rawSubs.slice(0, EXPENSE_CONFIG.MAX_COMBO_SUBS);
        if (rawSubs.length > EXPENSE_CONFIG.MAX_COMBO_SUBS) {
          logger.warn(
            `Combinational turn has ${rawSubs.length} sub-requests (cap ${EXPENSE_CONFIG.MAX_COMBO_SUBS}) — folding extras into the last sub`,
          );
          const extras = rawSubs
            .slice(EXPENSE_CONFIG.MAX_COMBO_SUBS)
            .map((s: any) => s.text.trim())
            .join('\n');
          capped[capped.length - 1] = {
            ...capped[capped.length - 1],
            text: `${capped[capped.length - 1].text.trim()}\n${extras}`,
          };
        }
        const combo: Array<{ text: string; intent: string }> = capped.map(
          (s: any) => ({
            text: s.text.trim(),
            intent: s.intent,
          }),
        );
        subRequests = combo;
        logger.log(
          `Combinational turn: ${combo.length} sub-requests [${combo.map((s) => s.intent).join(', ')}]`,
        );
      }

      return {
        intent,
        classificationConfidence: result.confidence,
        subRequests,
        // NOTE: pendingSubs is deliberately NOT reset here — a PENDING divert
        // (mid-confirm question) passes through classify, and wiping it would
        // destroy the deferred analytical subs of a mixed turn. Fresh turns
        // always find it empty (answered after write, cleared on cancel/STOP).
        // A understood intent resets the gibberish counter; UNKNOWN keeps it
        // (request_user_clarification increments and bounds it).
        unknownAttempts: intent === 'UNKNOWN' ? state.unknownAttempts || 0 : 0,
        // Fresh turn: clear any STALE error/status left in the checkpoint by
        // an earlier failed turn. Without this, one failure poisons every
        // later response (cached error banner + failed tracking forever).
        error: null,
        status: null,
        // A chart belongs to the single turn that generated it. The channel
        // persists in the checkpoint, so every entry node must clear it —
        // otherwise one chart is re-attached to every later balance, confirm
        // card and write receipt (62KB each, accumulating in DOM + checkpoint).
        // Same for queryNote: a broaden/cap note from an earlier turn must
        // never leak into a fresh answer (it once confessed broadening on a
        // same-day result).
        chartImage: null,
        queryNote: null,
        // Terminology answers are per-turn: a stale list request must never
        // leak into a fresh query (same checkpoint family as chart/error).
        terminologyListRequested: null,
        terminologyLists: null,
        // A fresh user turn consumes or voids any outstanding broaden offer:
        // only routeFromStart's explicit affirmation path may act on it.
        broadenOffered: false,
        ...(divertedFromClarification
          ? {
              workflowMode: WorkflowMode.IDLE,
              validationStatus: null,
              missingFields: [],
              extractionAmbiguities: [],
              clarificationAttempts: 0,
              clarificationRounds: 0,
              pendingClarificationContext: null,
              clarificationData: null,
              rawTransactions: [],
              // Abandoned mid-clarification combinational subs would orphan
              // (no transaction will ever complete to trigger them).
              subRequests: null,
              pendingSubs: [],
            }
          : {}),
        // Transcript: this node is the entry point for new requests
        // (and AWAITING_USER_CLARIFICATION resumes).
        ...userEntry(state),
        ...countLlm(state, result.usage),
      };
    },

    // ========================================
    // TRANSACTION PATH
    // ========================================

    parseTransactions: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log('Parsing transactions from message');

      // Segment-fallback extraction: multi-line batches whose lines the LLM
      // silently drops are re-extracted per segment (see helper).
      const result = await extractWithSegmentFallback(
        state.message,
        transactionExtractor,
      );

      // Validate LLM output shape before it enters graph state. On failure,
      // SANITIZE rows into incomplete-but-valid form instead of dropping the
      // batch: a missing amount is a clarification slot, not corruption, and
      // nuking loses perfectly-parsed siblings. Every incomplete slot is
      // re-derived by validate_transaction_data and asked about; COMPLETE
      // still requires amount>0, real description, explicit mode and a valid
      // direction, so nothing sanitized can reach the sheet.
      if (schemaValidator) {
        const validation = schemaValidator.validateTransactionBatch(
          result.transactions || [],
        );
        if (!validation.valid) {
          logger.warn(
            `Transaction extraction failed schema validation (${validation.errors.join('; ')}) — sanitizing rows instead of dropping`,
          );
          return {
            rawTransactions: (result.transactions || []).map(
              sanitizeExtractedRow,
            ),
            extractionConfidence: 0,
            extractionAmbiguities: [],
            clarificationAttempts: 0,
            clarificationRounds: 0,
            ...countLlm(state, result.usage, result.calls),
          };
        }
      }

      return {
        rawTransactions: result.transactions,
        extractionConfidence: result.confidence || 1.0,
        // needsClarification/ambiguities are part of the extractor contract —
        // carry them forward so validate_transaction_data can force
        // clarification instead of acting on a guess.
        extractionAmbiguities: result.ambiguities,
        // Fresh extraction = fresh clarification cycle: reset both counters.
        clarificationAttempts: 0,
        clarificationRounds: 0,
        ...countLlm(state, result.usage, result.calls),
      };
    },

    validateTransactionData: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log(`Validating ${state.rawTransactions?.length || 0} transactions`);

      // Empty extraction (LLM found nothing, or schema validation rejected
      // the output) → treat as missing info so the user is asked to rephrase
      // with amount, description and payment mode.
      if (!state.rawTransactions || state.rawTransactions.length === 0) {
        logger.warn('No transactions extracted — requesting clarification');
        return {
          validationStatus: 'MISSING_INFO',
          missingFields: ['amount', 'description', 'mode'],
        };
      }

      const missingFields: string[] = [];

      // Self-transfer expansion (LLM-first): rows carrying a structurally
      // valid transfer claim ({sourceMode, destMode} from the extractor, which
      // alone judges transfer-vs-direct intent) are REPLACED here by their two
      // legs (DEBIT source + CREDIT dest) BEFORE any missing check, so legs
      // flow through the normal machinery (targeting, confirm, edits, cancel)
      // as ordinary settled rows. Malformed claims are stripped to null and
      // the row takes the normal direct path. Normal single rows (transfer
      // null — paid-to/received-from included) pass through byte-identical.
      const expanded = expandTransferRows(state.rawTransactions || []);
      // Model-declared uncertainty outranks model-declared transfer roles: if
      // the extractor itself flagged mode/method ambiguity, expansion is
      // DEFERRED (ask first, expand after the answer). Expanding over an
      // ambiguity would hide the model's own doubt behind confident legs.
      // Same keyword test as the ambiguity→fields mapper below, by design.
      const modelUnsureAboutModes = (
        (state.extractionAmbiguities || []) as string[]
      ).some((n) =>
        /mode|pay|method|phonepe|wallet|money|bank|cash|card/i.test(n),
      );
      const expandedTransactions = modelUnsureAboutModes
        ? state.rawTransactions || []
        : expanded.rows;
      if (expanded.expanded && !modelUnsureAboutModes) {
        logger.log(
          `Transfer expansion: ${state.rawTransactions.length} row(s) → ${expandedTransactions.length} leg(s)`,
        );
      }
      if (expanded.expanded && modelUnsureAboutModes) {
        logger.log(
          'Transfer expansion deferred: extractor flagged mode ambiguity — asking first, expanding after the answer',
        );
      }

      // Per-item mode check: a batch message names many modes across lines
      // ("...phonepay\n...wallet"), so whole-message mode counting strips
      // EVERY item's mode and the merge later broadcasts one answer across
      // the batch. When line count matches transaction count, check each item
      // against its OWN line (the extractor emits rows in input order).
      // Otherwise (single message, count mismatch) keep the legacy
      // whole-message check.
      const messageLines = splitBatchSegments(state.message || '');
      const txnsForCheck = expandedTransactions;
      const perItemModes =
        txnsForCheck.length > 0 &&
        messageLines.length === txnsForCheck.length;
      const wholeModes = detectMentionedModes(state.message || '');
      // Home lines (also used by the ambiguity guard below): the ORIGINAL
      // message's lines are a row's "home".
      const ctxOrig: string =
        state.pendingClarificationContext?.originalMessage || '';
      const homeLines = splitBatchSegments(ctxOrig);
      const homePerItem =
        txnsForCheck.length > 0 && homeLines.length === txnsForCheck.length;
      // Per-row verdicts via the shared mirror (validator and question
      // targeter MUST agree — see buildRowProbes).
      const probes = buildRowProbes(state, txnsForCheck);
      for (let i = 0; i < txnsForCheck.length; i++) {
        // Never accept an extractor default as "how they paid" — only the
        // user's own explicit mention counts (per item line for batches).
        // Never accept an invented placeholder as "what it was for".
        // Never accept an unconfirmed CREDIT — incoming money must carry a
        // credit signal in the user's own words, or be explicitly confirmed.
        // (DEBIT is the displayed default and is always shown at confirm.)
        missingFields.push(...rowMissingReasons(txnsForCheck[i], probes[i]));
      }

      // DETERMINISTIC mode-ambiguity guard (does not trust the LLM's pick).
      // Batch-scoped: a batch message legitimately carries many modes across
      // lines — that is DISTRIBUTION, not ambiguity. Strip the mode ONLY for
      // rows whose OWN line names 2+ methods. Single messages keep the legacy
      // whole-message rule (a guess is stripped back to null so the mode
      // stays missing until the user confirms one — it must never reach the
      // workbook unconfirmed).
      const ctxModes: string[] =
        state.pendingClarificationContext?.ambiguousModes || [];
      const mentionedModes = [
        ...new Set([
          ...wholeModes,
          ...ctxModes,
        ]),
      ];
      let rawTransactions = expandedTransactions;
      if (perItemModes) {
        rawTransactions = txnsForCheck.map((txn, i) => {
          // Transfer legs carry LLM-resolved roles, not guesses — the
          // ambiguity guard must never strip them back to null.
          if ((txn as any).transferLeg) {
            return txn;
          }
          if (detectMentionedModes(messageLines[i]).length > 1) {
            logger.warn(
              `Ambiguous payment mode on batch line ${i + 1} — stripping guessed mode, forcing clarification.`,
            );
            missingFields.push('mode');
            return { ...txn, mode: null };
          }
          return txn;
        });
      } else if (mentionedModes.length > 1) {
        logger.warn(
          `Ambiguous payment mode — message mentions ${mentionedModes.join(', ')}. Stripping guessed mode, forcing clarification.`,
        );
        // Never wipe a mode established in the row's home (original) line or
        // by an earlier answer that filled this row — a confused reply
        // ("cash or bank") strips only unestablished rows. Transfer legs are
        // likewise role-resolved, never stripped.
        rawTransactions = rawTransactions.map((txn, i) => {
          if ((txn as any).transferLeg) {
            return txn;
          }
          const p = probes[i];
          const norm = normalizeModeLabel(txn.mode);
          if (
            txn.mode &&
            p &&
            ((p.homeModes.length === 1 && norm === p.homeModes[0]) ||
              (p.answeredModes.length > 0 &&
                p.answeredModes.includes(norm)))
          ) {
            return txn;
          }
          missingFields.push('mode');
          return {
            ...txn,
            mode: null,
          };
        });
      }

      if (missingFields.length > 0) {
        logger.warn(`Missing fields: ${[...new Set(missingFields)].join(', ')}`);
        return {
          rawTransactions,
          validationStatus: 'MISSING_INFO',
          missingFields: [...new Set(missingFields)],
        };
      }

      // Honor the extractor's own ambiguity flag (only when the basic fields
      // are otherwise complete). Maps its notes to missing fields so the user
      // is asked instead of the graph acting on a guess.
      if (state.extractionAmbiguities && state.extractionAmbiguities.length > 0) {
        const notes = state.extractionAmbiguities.join(' ').toLowerCase();
        const fields: string[] = [];
        if (/amount|much|price|cost|number/.test(notes)) fields.push('amount');
        if (/descri|merchant|what|item/.test(notes)) fields.push('description');
        if (/mode|pay|method|phonepe|wallet|money|bank|cash|card/.test(notes)) fields.push('mode');
        logger.warn(
          `Extractor reported ambiguities (${state.extractionAmbiguities.join('; ')}) — requesting clarification for: ${fields.length > 0 ? fields.join(', ') : 'amount, description, mode'}`,
        );
        return {
          // Carry the in-effect rows (deferred expansion keeps the raw rows;
          // otherwise requestClarification would target rows validation never
          // saw, and legs/claims would silently vanish from state).
          rawTransactions: expandedTransactions,
          validationStatus: 'MISSING_INFO',
          missingFields: fields.length > 0 ? [...new Set(fields)] : ['amount', 'description', 'mode'],
        };
      }

      // Infer category if missing (basic heuristic)
      // Descriptions are normalized to CAPS here so the user confirms EXACTLY
      // what lands in the sheet (matches the book's all-caps convention).
      // NOTE: maps the EXPANDED rows (transfer legs included), never the raw
      // extractor output — mapping state.rawTransactions here would confirm
      // unexpanded transfer parents and silently drop the legs.
      const validated = (rawTransactions || []).map((txn) => ({
        ...txn,
        description:
          typeof txn.description === 'string'
            ? txn.description.trim().toUpperCase()
            : txn.description,
        category: txn.category || null, // Keep suggested category or null
        date: txn.date || new Date().toISOString().split('T')[0],
      }));

      logger.log(`Validation complete: ${validated.length} transactions validated`);

      return {
        validationStatus: 'COMPLETE',
        validatedTransactions: validated,
      };
    },

    requestClarification: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log(`Requesting clarification for missing fields: ${state.missingFields?.join(', ')}`);

      // Targeted slot-fill: find the FIRST (field, row) still missing so the
      // question — and later the merge — addresses ONE item, never the whole
      // batch. (Asking "how did you pay for X?" then broadcasting the answer
      // to every row silently rewrites already-correct modes.)
      // Uses the validation-mirror reasons (not lax value-absence): a row
      // holding an unsignaled CREDIT guess IS still missing its direction,
      // and must be targeted — otherwise the target defaults to row 0 and
      // row 0's answered question repeats forever.
      const rows = state.rawTransactions || [];
      const missing = state.missingFields || [];
      // Same shared mirror as validation (same inputs → same verdicts).
      const probes = buildRowProbes(state, rows);
      let targetField = missing[0] || '';
      let targetIndex = 0;
      outer: for (const f of missing) {
        for (let i = 0; i < rows.length; i++) {
          if (rowMissingReasons(rows[i], probes[i]).includes(f)) {
            targetField = f;
            targetIndex = i;
            break outer;
          }
        }
      }

      // Contextual question: reference what the TARGET item already gave
      // (amount / description) so repeated flows don't read as the same script.
      // Transfer fork: a mode question on a row naming 2+ methods offers both
      // readings (transfer vs single) and records the ask so the reply parses
      // as roles, not as a single mode that would drop the destination.
      const targetRow: any = rows[targetIndex];
      const targetProbe = buildRowProbes(state, rows)[targetIndex];
      logger.log(
        `Clarification target: field=${targetField} index=${targetIndex} ` +
          `itemModes=${JSON.stringify((targetProbe as RowProbe | undefined)?.itemModes || [])} ` +
          `homeModes=${JSON.stringify((targetProbe as RowProbe | undefined)?.homeModes || [])} ` +
          `srcLine=${(targetRow as any)?.sourceLine ?? 'none'} legs=${rows.filter((r: any) => r?.transferLeg).length}/${rows.length}`,
      );
      const targetModes = [
        ...new Set([
          ...((targetProbe as RowProbe | undefined)?.itemModes || []),
          ...((targetProbe as RowProbe | undefined)?.homeModes || []),
        ]),
      ];
      const transferAsk =
        targetField === 'mode' &&
        !targetRow?.transferLeg &&
        targetModes.length >= 2
          ? { index: targetIndex, modes: targetModes }
          : null;
      const question = buildClarificationQuestion(
        [targetField],
        targetRow,
        transferAsk ? { transferModes: transferAsk.modes } : undefined,
      );

      return {
        ...assistantReply(state, question),
        workflowMode: WorkflowMode.AWAITING_CLARIFICATION,
        pendingClarificationContext: {
          missing,
          targetField,
          targetIndex,
          rawTransactions: rows,
          // Answer trail survives across rounds (rebuilt context must not
          // drop it, or turn-3 answers re-dirty turn-2's settled slots).
          filledByAnswer:
            state.pendingClarificationContext?.filledByAnswer || {},
          // Transfer fork marker: when the mode question offered both
          // readings, the reply parses as source→dest roles (parse node).
          // Cleared on use; single-mode replies ignore it.
          transferAsk: transferAsk || null,
          // Original message: parse_clarification combines it with the reply
          // so bare answers ("100") extract in full context. Set ONCE — later
          // rounds must NOT overwrite it with the latest reply, or the
          // combined context degrades into reply-fragments ("dunno meh").
          originalMessage:
            state.pendingClarificationContext?.originalMessage ||
            state.message ||
            '',
          // Persisted ambiguity: union of any previous ambiguity with modes
          // mentioned in THIS message (never overwrite-drop it — merge clears
          // it only when the user answers with exactly one mode). Batch
          // messages legitimately carry many modes across lines, so they
          // store NO whole-message ambiguity (line-local check in validation
          // handles real per-item ambiguity instead).
          ambiguousModes: (() => {
            const lines = splitBatchSegments(state.message || '');
            if (rows.length > 0 && lines.length === rows.length) return [];
            return [
              ...new Set([
                ...((state.pendingClarificationContext?.ambiguousModes || []) as string[]),
                ...detectMentionedModes(state.message || ''),
              ]),
            ];
          })(),
        },
      };
      // Node returns → graph reaches END → checkpoint saved → HTTP response sent
    },

    parseClarification: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log('Parsing clarification response');

      // The reply ("100", "phonepay") is usually a bare value for one of the
      // known-missing fields. Parsing it IN ISOLATION mangles it (a lone
      // "100" has no description/mode context → empty extraction → merge over
      // an empty batch stays empty → ask-again loop → reject). Instead extract
      // from ORIGINAL + REPLY combined, then overlay deterministic coercion of
      // the reply itself. Accumulated answers survive via merge_with_pending
      // (meaningful-merge over checkpointed rawTransactions).
      const ctx = state.pendingClarificationContext || {};
      const missing: string[] = ctx.missing || [];
      const reply = state.message || '';
      const combined = `${ctx.originalMessage || ''} ${reply}`.trim();

      let usage = EMPTY_USAGE;
      let calls = 1;
      let base: Record<string, any> = {};
      try {
        // Same segment-fallback as the fresh path: the combined re-parse
        // must not silently drop batch lines either.
        const result = await extractWithSegmentFallback(
          combined,
          transactionExtractor,
        );
        usage = result.usage;
        calls = result.calls;
        // Targeted batch: re-parse yields rows in input order — read the
        // TARGET row, not always [0], or item 1's values land on item 3.
        const txList = result.transactions || [];
        const tIdx = Number.isInteger(ctx.targetIndex)
          ? (ctx.targetIndex as number)
          : 0;
        const safeIdx =
          txList.length > 0
            ? Math.min(Math.max(tIdx, 0), txList.length - 1)
            : 0;
        base = txList[safeIdx] || {};
      } catch {
        // Deterministic coercion below stands on its own.
      }

      // Deterministic coercion of the REPLY wins for the fields we asked about.
      const coerced: Record<string, any> = {};
      if (missing.includes('amount')) {
        const amt = parseAmountReply(reply);
        if (amt !== null) coerced.amount = amt;
      }
      if (missing.includes('mode')) {
        const modes = detectMentionedModes(reply);
        if (modes.length === 1) coerced.mode = modes[0];
      }
      if (missing.includes('description')) {
        const text = reply.trim();
        const looksLikeValue =
          /^\d+(\.\d+)?\s*k?$/i.test(text) ||
          detectMentionedModes(text).length > 0;
        if (text && !looksLikeValue) coerced.description = text;
      }
      if (missing.includes('direction')) {
        if (CREDIT_SIGNALS.test(reply)) coerced.direction = 'CREDIT';
        else if (DEBIT_SIGNALS.test(reply)) coerced.direction = 'DEBIT';
      }

      // Restrict the combined-parse overlay to the ASKED fields only, so a
      // re-parse can never overwrite already-good data (e.g. a re-guessed
      // amount clobbering the confirmed one).
      const allowed = new Set(missing);
      const filteredBase: Record<string, any> = {};
      for (const [key, value] of Object.entries(base)) {
        if (!allowed.has(key)) continue;
        if (value === undefined || value === null || value === '') continue;
        if (key === 'amount' && (typeof value !== 'number' || value <= 0))
          continue;
        filteredBase[key] = value;
      }

      return {
        clarificationData: { ...filteredBase, ...coerced },
        // Fresh turn: drop any stale error/status from an earlier failure,
        // and any stale chart from an earlier chart turn (the image belongs
        // to its own turn only — never re-attach it here).
        error: null,
        status: null,
        chartImage: null,
        // A clarification answer voids any broaden offer (it answers the
        // waiting flow, not the old zero-hit ask).
        broadenOffered: false,
        // Transcript: this node is the resume entry for AWAITING_CLARIFICATION.
        ...userEntry(state),
        ...countLlm(state, usage, calls),
      };
    },

    mergeWithPending: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log('Merging clarification data with pending transactions');

      // Merge ONLY meaningful clarification fields (skip empties/zero-amount
      // so good checkpointed data is never clobbered by a bare reply parse).
      const meaningful: Record<string, any> = {};
      for (const [key, value] of Object.entries(state.clarificationData || {})) {
        if (value === undefined || value === null || value === '') continue;
        if (key === 'amount' && (typeof value !== 'number' || value <= 0)) continue;
        meaningful[key] = value;
      }

      // Skeleton base: when the initial extraction was EMPTY (schema-rejected),
      // there are no rows to merge into — start from one empty skeleton so the
      // clarification answer actually lands somewhere instead of mapping to [].
      const baseRows =
        state.rawTransactions && state.rawTransactions.length > 0
          ? state.rawTransactions
          : [{}];
      // Targeted slot-fill: the answer belongs to the item the question asked
      // about (ctx.targetIndex) — other rows keep their values even when they
      // share the field name. Without this, answering one item's mode
      // overwrites every row's mode (B4). Legacy fallback (no valid target):
      // fill only rows actually missing each field — never broadcast.
      const t = (state.pendingClarificationContext || {}).targetIndex;
      const targeted =
        Number.isInteger(t) && (t as number) >= 0 && (t as number) < baseRows.length;
      // Answer trail: record WHICH reply filled WHICH row, so later resume
      // turns accept those modes as established (a turn-3 direction answer
      // must not re-dirty the mode answered in turn 2).
      const replyText = state.message || '';
      const filledByAnswer: Record<number, string> = {
        ...((state.pendingClarificationContext || {}).filledByAnswer || {}),
      };
      const merged = baseRows.map((txn, i) => {
        if (targeted) {
          if (i === t) {
            filledByAnswer[i] = `${filledByAnswer[i] || ''} ${replyText}`.trim();
            return { ...txn, ...meaningful };
          }
          return txn;
        }
        if (baseRows.length === 1) {
          filledByAnswer[i] = `${filledByAnswer[i] || ''} ${replyText}`.trim();
          return { ...txn, ...meaningful };
        }
        const fill: Record<string, any> = {};
        for (const [k, v] of Object.entries(meaningful)) {
          if (rowMissingField(txn, k)) fill[k] = v;
        }
        if (Object.keys(fill).length > 0) {
          filledByAnswer[i] = `${filledByAnswer[i] || ''} ${replyText}`.trim();
        }
        return { ...txn, ...fill };
      });

      // Transfer-group fill: a description/amount/date answer belongs to the
      // whole logical transaction, so propagate an asked-field fill from the
      // target leg to same-group legs that still miss it — asking per leg
      // repeats forever (B4-shape bug with legs). Mode/direction stay per-row
      // by design (OUT vs IN legs differ). Non-transfer rows have no group:
      // no-op for them. Good values are never clobbered (missing-only fill),
      // and deliberate per-item EDITS bypass this path entirely (applyEdits).
      {
        const groups: Record<string, number[]> = {};
        merged.forEach((txn: any, i: number) => {
          const g = txn?.transferGroup;
          if (g) (groups[g] = groups[g] || []).push(i);
        });
        for (const idxs of Object.values(groups)) {
          for (const k of ['description', 'amount', 'date']) {
            if ((meaningful as Record<string, any>)[k] === undefined) continue;
            for (const j of idxs) {
              if (rowMissingField(merged[j], k)) {
                merged[j] = {
                  ...(merged[j] as any),
                  [k]: (meaningful as Record<string, any>)[k],
                };
                filledByAnswer[j] =
                  `${filledByAnswer[j] || ''} ${replyText}`.trim();
              }
            }
          }
        }
      }

      // Transfer-fork resolution (reply shapes the roles, never a single mode
      // that would drop the destination): when the mode question offered both
      // readings, a reply naming both modes sets source→dest in reply order
      // directly on the target row; validation expands from there. Anything
      // less falls through to the normal single-mode merge below.
      let transferResolved: { source: string; dest: string } | null = null;
      {
        const tAsk = (state.pendingClarificationContext || {}).transferAsk as
          | { index?: number; modes?: string[] }
          | null;
        if (tAsk && Array.isArray(tAsk.modes) && tAsk.modes.length >= 2) {
          transferResolved = parseTransferReply(replyText, tAsk.modes);
          if (
            transferResolved &&
            Number.isInteger(t) &&
            (t as number) >= 0 &&
            (t as number) < merged.length
          ) {
            logger.log(
              `Transfer fork resolved by user reply (${transferResolved.source} → ${transferResolved.dest})`,
            );
            merged[t as number] = {
              ...(merged[t as number] as any),
              transferSource: transferResolved.source,
              transferDest: transferResolved.dest,
            };
            filledByAnswer[t as number] =
              `${filledByAnswer[t as number] || ''} ${replyText}`.trim();
          } else {
            transferResolved = null;
          }
        }
      }

      // Ambiguity resolution: if the original message named 2+ modes and the
      // user just answered with exactly ONE mode, the ambiguity is resolved —
      // clear it so validation stops stripping the confirmed mode. A resolved
      // transfer fork clears it too (roles now settle the row, not the
      // mention-count guard).
      const ctx = state.pendingClarificationContext || {};
      let ambiguousModes: string[] = ctx.ambiguousModes || [];
      if (transferResolved) {
        ambiguousModes = [];
      } else if (ambiguousModes.length > 1) {
        const replyModes = detectMentionedModes(state.message || '');
        if (replyModes.length === 1) {
          logger.log(
            `Mode ambiguity resolved by user reply (${replyModes[0]}) — clearing`,
          );
          ambiguousModes = [];
        }
      }

      // Progress-based retry budget: the counter grows ONLY when the answer
      // filled NONE of the asked fields with validation-acceptable values.
      // Sensible answers never consume budget, no matter how many turns the
      // chain takes; junk answers burn one retry each, so the loop still
      // provably terminates (plus an absolute round cap — see below).
      const asked: string[] = ctx.missing || [];
      const replyModes = detectMentionedModes(state.message || '');
      const filledAsked = asked.filter((k) => {
        const v = (meaningful as Record<string, any>)[k];
        if (k === 'amount') return typeof v === 'number' && v > 0;
        // A description only counts if it isn't a placeholder AND isn't bare
        // junk: require at least 3 letters (filters "dunno"/"meh"/"??").
        if (k === 'description')
          return (
            !isGenericDescription(v) &&
            /[a-zA-Z]{3,}/.test(String(v || ''))
          );
        // A mode only counts if the USER stated exactly that one mode —
        // extractor guesses never count as progress.
        if (k === 'mode')
          return (
            replyModes.length === 1 && normalizeModeLabel(v) === replyModes[0]
          );
        return v !== undefined;
      });
      const progressed = filledAsked.length > 0 || !!transferResolved;
      const clarificationAttempts =
        (state.clarificationAttempts || 0) + (progressed ? 0 : 1);
      // Absolute backstop: total clarification rounds on this cycle, so even
      // a stubborn junk-answer loop (garbage that looks fillable) terminates.
      const clarificationRounds = (state.clarificationRounds || 0) + 1;
      if (!progressed) {
        logger.warn(
          `Clarification answer filled none of [${asked.join(', ')}] — retry budget ${clarificationAttempts}/${EXPENSE_CONFIG.MAX_CLARIFICATION_ATTEMPTS} (round ${clarificationRounds}/${EXPENSE_CONFIG.MAX_CLARIFICATION_ROUNDS})`,
        );
      }

      return {
        rawTransactions: merged,
        clarificationAttempts,
        clarificationRounds,
        workflowMode: WorkflowMode.PROCESSING, // Clear waiting state
        // Consume the ambiguities: the user just answered the clarification.
        // Without this, stale notes from the checkpoint would force a
        // second clarification round on the already-answered message.
        extractionAmbiguities: [],
        pendingClarificationContext: {
          ...ctx,
          ambiguousModes,
          filledByAnswer,
          // One-shot fork marker: consumed above (resolved or not), never
          // carried into later turns where it would misparse fresh replies.
          transferAsk: null,
        },
      };
    },

    presentBatch: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log(`Presenting batch of ${state.validatedTransactions?.length || 0} transactions`);

      const presentation = formatTransactionBatch(
        state.validatedTransactions || [],
      );

      const batchText = presentation + '\n\nConfirm? (yes/no/edit)';
      return {
        lastResponse: batchText,
        pendingBatch: state.validatedTransactions || [],
        workflowMode: WorkflowMode.PENDING_CONFIRMATION,
        // Transcript: user-visible turn, restored on refresh recovery.
        // The pending batch snapshot travels WITH the message so the
        // interactive review card (Confirm/Cancel buttons) survives reloads.
        messages: [
          {
            id: `${state.requestId}-asst`,
            role: 'assistant' as const,
            content: batchText,
            timestamp: new Date().toISOString(),
            pendingBatch: state.validatedTransactions || [],
          },
        ],
      };
      // Node returns → graph reaches END → checkpoint saved → HTTP response sent
    },

    parseEditOrConfirm: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log('Parsing edit/confirm response');

      const result = await editParser.parse(
        state.message,
        state.pendingBatch || [],
      );

      // Map parser result to confirmAction
      let confirmAction: 'CONFIRM' | 'EDIT' | 'CANCEL' = 'CONFIRM';
      if (result.edits && result.edits.length > 0) {
        confirmAction = 'EDIT';
      } else if (result.isConfirmation) {
        confirmAction = 'CONFIRM';
      } else if (result.needsClarification) {
        confirmAction = 'CANCEL';
      }

      return {
        confirmAction,
        edits: result.edits || [],
        // Fresh turn: drop any stale error/status from an earlier failure,
        // and any stale chart from an earlier chart turn (a write receipt or
        // re-presented card must never carry last month's chart image).
        error: null,
        status: null,
        chartImage: null,
        // A confirm/edit answer voids any broaden offer (it answers the
        // pending batch, not the old zero-hit ask).
        broadenOffered: false,
        // Transcript: this node is the resume entry for PENDING_CONFIRMATION.
        ...userEntry(state),
        ...countLlm(state, result.usage),
      };
    },

    mergeEdits: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log(`Merging ${state.edits?.length || 0} edits into batch`);

      const updated = applyEdits(state.pendingBatch || [], state.edits || []);

      return {
        validatedTransactions: updated,
        pendingBatch: updated,
      };
    },

    writeBatch: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log(`Writing batch of ${state.pendingBatch?.length || 0} transactions`);

      // Defense in depth: NEVER attempt a financial write with an empty batch.
      // (Routing already prevents this; this guard makes it structurally
      // impossible even if routing changes.)
      if (!state.pendingBatch || state.pendingBatch.length === 0) {
        logger.error('write_batch reached with empty pendingBatch — refusing to write');
        return {
          status: 'failed',
          error: 'empty_batch',
          ...assistantReply(
            state,
            'There is nothing to save yet. Tell me a transaction first — e.g. "spent 500 on groceries via phonepay".',
          ),
          workflowMode: WorkflowMode.IDLE,
        };
      }

      // CRITICAL SAFETY CHECKS (see architecture Section 2.3.6)

      // 1. Check ownership loss
      const ownershipLostKey = `agent-fox:ownership-lost:${state.threadId}:${state.requestId}`;
      const ownershipLost = await redis.get(ownershipLostKey);
      if (ownershipLost === '1') {
        logger.error(`Ownership lost for thread ${state.threadId}, aborting write`);
        if (state.flowTrackingId) {
          await flowTrackingService.fail(state.flowTrackingId, {
            reason: 'ownership_lost',
            error: 'Lock ownership lost during execution',
          });
        }
        return {
          status: 'failed',
          error: 'ownership_lost',
          ...assistantReply(
            state,
            'Request terminated due to concurrent access. Please try again.',
          ),
        };
      }

      // 2. Check cancellation
      const cancelKey = `agent-fox:cancel:${state.threadId}:${state.requestId}`;
      const cancelled = await redis.get(cancelKey);
      if (cancelled === '1') {
        logger.log(`Execution cancelled for thread ${state.threadId}`);
        return {
          status: 'stopped',
          error: 'cancelled_by_user',
          ...assistantReply(state, 'Transaction cancelled.'),
        };
      }

      // 3. Check idempotency
      const idempotencyKey = `agent-fox:committed:${state.requestId}`;
      const alreadyCommitted = await redis.get(idempotencyKey);
      if (alreadyCommitted === '1') {
        logger.log(`Request ${state.requestId} already committed (idempotent)`);
        return {
          status: 'success',
          ...assistantReply(state, 'Transaction already recorded.'),
          pendingBatch: null,
          workflowMode: WorkflowMode.IDLE,
        };
      }

      // 4. ALL CHECKS PASSED - Execute write
      try {
        logger.log('Executing write batch tool');

        // Execute tool via ToolExecutor — pass allowedToolCodes to enforce DB allow-list.
        // Map suggestedCategory -> colourCategory: the graph carries the LLM's
        // suggested category, the tool contract expects colourCategory.
        // Without this mapping every write silently loses its category color.
        const result = await toolExecutor.execute(
          'log_transaction',
          {
            transactions: (state.pendingBatch || []).map((tx: any) => ({
              ...tx,
              colourCategory:
                tx.colourCategory ?? tx.suggestedCategory ?? null,
            })),
            userId: state.userId,
          },
          allowedToolCodes,
        );

        // The tool reports atomic batch outcome. A success:false means NOTHING
        // was persisted (validation abort, S3 concurrency rejection, or upload
        // failure) — surface it WITHOUT marking idempotency or clearing state.
        if (result && result.success === false) {
          logger.warn(`Write batch tool reported failure: ${result.error}`);
          const failureText =
            typeof result.error === 'string' && result.error.length > 0
              ? result.error
              : 'Failed to write transactions. Please try again.';
          return {
            status: 'failed',
            error: result.error || 'tool_execution_failed',
            ...assistantReply(state, failureText),
            ...countTool(state),
          };
        }

        // Mark as committed (idempotency protection)
        // node-redis v4 requires options object, not positional 'EX' string
        await redis.set(idempotencyKey, '1', { EX: 86400 }); // 24 hours

        logger.log(`Successfully wrote ${state.pendingBatch?.length || 0} transactions`);

        return {
          status: 'success',
          ...assistantReply(
            state,
            `Logged ${state.pendingBatch?.length || 0} transaction(s) successfully.`,
          ),
          pendingBatch: null,
          workflowMode: WorkflowMode.IDLE,
          ...countTool(state),
        };
      } catch (error) {
        logger.error(
          `Write batch failed: ${error instanceof Error ? error.message : String(error)}`,
        );

        // Handle specific error cases
        if (
          error instanceof Error &&
          error.message.includes('PreconditionFailed')
        ) {
          return {
            status: 'failed',
            error: 'workbook_modified_concurrently',
            ...assistantReply(
              state,
              'Your transaction conflicts with another recent update. Please retry.',
            ),
          };
        }

        if (
          error instanceof Error &&
          error.message.includes('ConditionalRequestConflict')
        ) {
          return {
            status: 'failed',
            error: 'conditional_write_conflict',
            ...assistantReply(
              state,
              'Workbook conflict detected. Please retry your request.',
            ),
          };
        }

        // Generic error
        const genericText = 'Failed to write transactions. Please try again.';
        return {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
          ...assistantReply(state, genericText),
        };
      }
    },

    clearBatch: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log('Clearing pending batch');

      // Full reset: cancel must leave no stale transaction/clarification
      // state in the checkpoint that a later validate could resurrect.
      // Deferred analytical subs die with the turn (cancel aborts everything
      // the message asked for — predictable, documented).
      return {
        pendingBatch: null,
        rawTransactions: [],
        validatedTransactions: [],
        clarificationData: null,
        extractionAmbiguities: [],
        clarificationAttempts: 0,
        clarificationRounds: 0,
        pendingClarificationContext: null,
        missingFields: [],
        validationStatus: null,
        confirmAction: null,
        edits: [],
        workflowMode: WorkflowMode.IDLE,
        subRequests: null,
        pendingSubs: [],
        broadenOffered: false,
        ...assistantReply(state, 'Transaction cancelled.'),
      };
    },

    start_combination: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      // Mixed turn entry: partition the split. Transaction texts (newline-
      // joined, preserving per-line ↔ per-row alignment) become THE message
      // for the normal multi-turn transaction path; analytical (+UNKNOWN)
      // subs wait in pendingSubs for fresh post-write answers. No transcript
      // write here — classify_intent already recorded the user's turn.
      const subs = state.subRequests || [];
      const txnTexts = subs
        .filter(
          (s) =>
            s.intent === 'NEW_TRANSACTION_BATCH' ||
            s.intent === 'EDIT_OR_CONFIRM',
        )
        .map((s) => s.text);
      const pending = subs.filter(
        (s) => s.intent === 'ANALYTICAL_QUERY' || s.intent === 'UNKNOWN',
      );
      logger.log(
        `Starting combination: ${txnTexts.length} transaction part(s), ${pending.length} deferred analytical part(s)`,
      );
      return {
        message: txnTexts.join('\n'),
        intent: IntentType.NEW_TRANSACTION_BATCH,
        pendingSubs: pending,
      };
    },

    answer_subqueries: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      // All-analytical combination: answer every sub on its own scope in one
      // turn (no waiting involved — nothing to defer). The turn's working
      // scope becomes the zero-hit sub's filters when one zeroed (so a later
      // "yes" broadens the scope that actually asked), else the last sub's.
      const subs = state.subRequests || [];
      const answered = await answerSubList(
        {
          queryInterpreter,
          toolExecutor,
          answerGenerator,
          allowedToolCodes,
          workflowPrompt,
        },
        subs,
      );
      const base = state.metadata || {};
      logger.log(`Answered ${subs.length} sub-querie(s) in combination`);
      return {
        ...(answered.chartImage ? { chartImage: answered.chartImage } : {}),
        ...assistantReply(state, answered.text),
        workflowMode: WorkflowMode.IDLE,
        filters: answered.zeroFilters ?? answered.lastFilters ?? state.filters,
        metadata: {
          ...base,
          llmCalls: (base.llmCalls || 0) + answered.llmCalls,
          tokens: (base.tokens || 0) + answered.usage.totalTokens,
          toolCalls: (base.toolCalls || 0) + answered.toolCalls,
        },
      };
    },

    answer_deferred_subs: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      // Mixed-turn tail: the batch just wrote — answer the deferred
      // analytical subs from FRESH post-write reads (a balance answered
      // before the write would be stale). The combined receipt leads with
      // the write confirmation already in lastResponse, then the subs.
      const subs = state.pendingSubs || [];
      const answered = await answerSubList(
        {
          queryInterpreter,
          toolExecutor,
          answerGenerator,
          allowedToolCodes,
          workflowPrompt,
        },
        subs,
      );
      const base = state.metadata || {};
      logger.log(`Answered ${subs.length} deferred sub-querie(s) after write`);
      const receipt = state.lastResponse || '';
      const combined = receipt ? `${receipt}\n\n${answered.text}` : answered.text;
      return {
        ...(answered.chartImage ? { chartImage: answered.chartImage } : {}),
        ...assistantReply(state, combined),
        workflowMode: WorkflowMode.IDLE,
        pendingSubs: [],
        filters: answered.zeroFilters ?? answered.lastFilters ?? state.filters,
        metadata: {
          ...base,
          llmCalls: (base.llmCalls || 0) + answered.llmCalls,
          tokens: (base.tokens || 0) + answered.usage.totalTokens,
          toolCalls: (base.toolCalls || 0) + answered.toolCalls,
        },
      };
    },

    rejectIncompleteTransaction: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log(
        `Rejecting incomplete transaction after ${state.clarificationAttempts || 0} attempts`,
      );

      return {
        ...assistantReply(
          state,
          `I couldn't get enough information after ${state.clarificationAttempts || 0} attempts. Please try again with: amount, description, and payment mode.`,
        ),
        workflowMode: WorkflowMode.IDLE,
      };
    },

    // ========================================
    // QUERY PATH
    // ========================================

    interpretQuery: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log('Interpreting query');

      const result = await queryInterpreter.interpret(state.message);

      // Follow-up resolution ("give their details", "show them"): when the new
      // interpretation carries NO content filters of its own but the thread
      // already holds retrieved rows, reuse the previous scope and list
      // details instead of querying the whole book (or worse, going UNKNOWN).
      // NOTE: `sheets` is deliberately NOT a scope signal — the schema forces
      // the LLM to always emit a sheets array, so it can never indicate a
      // bare follow-up. Same for amountMin/amountMax, which are always
      // emitted (0 = unset, not a real bound).
      const f = result.filters || {};
      const amountFloor = f.amountMin ?? 0;
      const amountCeil = f.amountMax ?? 0;
      // Broaden-on-consent (detection only — the scoped return sits below,
      // after aggregation/filters are computed): "broaden it / wider / for
      // 2 weeks" reuses the PREVIOUS turn's scope (modes/categories/sheets)
      // with newly stated (or dropped) dates. Widening happens ONLY on the
      // user's word — never automatically (see validate/transform).
      const broadenHit =
        /\b(broaden|broader|widen|wider|expand|extend)\b/i.test(
          state.message || '',
        ) &&
        !!state.filters &&
        ((state.filters.modes?.length || 0) > 0 ||
          (state.filters.categories?.length || 0) > 0);
      if (broadenHit) {
        logger.log('Broaden-on-consent — reusing previous scope with new dates');
      }
      const hasOwnScope =
        (f.modes?.length || 0) > 0 ||
        (f.categories?.length || 0) > 0 ||
        !!f.dateFrom || !!f.dateTo || !!f.descriptionContains ||
        (f.tags?.length || 0) > 0 ||
        amountFloor !== 0 || amountCeil !== 0 ||
        (result.limit ?? null) !== null ||
        !!result.wantsBalances || !!result.chartRequested;

      if (!hasOwnScope && (state.retrievedTransactions?.length || 0) > 0 && !broadenHit) {
        logger.log('Bare follow-up — reusing previous retrieval scope for details');
        return {
          queryIntent: 'DETAIL_LIST',
          filters: state.filters,
          aggregation: null,
          timeRange: state.timeRange,
          balanceRequested: false,
          chartRequested: false,
          chartType: null,
          // A bare follow-up ("details?", "them?") IS a row-detail request.
          detailsRequested: true,
          ...countLlm(state, result.usage),
        };
      }

      // Forward the requested aggregation (if any) so the tool performs
      // deterministic SUM/COUNT/AVERAGE instead of the LLM doing arithmetic.
      const aggregationType = result.aggregationType || 'FILTER';
      const aggregation =
        aggregationType === 'SUM' ||
        aggregationType === 'COUNT' ||
        aggregationType === 'AVERAGE'
          ? {
              type: aggregationType,
              field: result.aggregationField || 'amount',
            }
          : null;

      // "Latest" support: newest-first row cap rides inside filters
      // (the tool applies it after all other filters).
      const filters = {
        ...(result.filters || {}),
        limit: result.limit ?? result.filters.limit ?? null,
      };

      logger.log(
        `Interpreted: intent=${aggregationType} limit=${filters.limit} balances=${!!result.wantsBalances} chart=${!!result.chartRequested} filters=${JSON.stringify(filters)}`,
      );

      // Balance routing has a deterministic backstop: if the MESSAGE asks
      // about balances, sheet balances are fetched even when the interpreter
      // forgot to set wantsBalances. Missing a balance answer is worse than
      // an extra read (which is free and side-effectless).
      const balanceHit = BALANCE_QUESTION_RE.test(state.message || '');
      const balanceRequested = !!result.wantsBalances || balanceHit;
      if (balanceRequested && !result.wantsBalances) {
        logger.log('Balance question detected deterministically — forcing sheet-balance read');
      }

      // No-period rule (owner's standing instruction — see
      // applyNoPeriodDefault): a transaction question with NO date frame and
      // NO sheet scope means the CURRENT month, never all-time.
      const scoped = applyNoPeriodDefault(filters, {
        aggregation,
        balanceRequested,
        wantsDetails: !!result.wantsDetails,
      });
      const queryNote: string | null = scoped.queryNote;
      if (scoped.queryNote) {
        logger.log(`No-period default applied: ${JSON.stringify(filters.sheets)} scope`);
      }

      // Column-vs-mode disambiguation (deterministic backstop for the prompt
      // rule above): "desc and money only" names OUTPUT COLUMNS — a lone
      // MONEY mode filter born from that same "money" would zero the query.
      // Dropped only in the combined column scope; every other mode reading
      // ("money transactions", "cash spending") keeps its filter.
      if (
        detailScopeFor(state.message, !!result.wantsDetails) ===
          'descriptions-and-amounts' &&
        (filters.modes || []).length === 1 &&
        String(filters.modes[0]).toUpperCase().replace(/\s+/g, '') === 'MONEY'
      ) {
        logger.log('Column-scope backstop: dropping lone MONEY mode filter');
        filters.modes = [];
      }

      // Broaden-on-consent return: previous scope (modes/categories/sheets)
      // with the newly interpreted (or dropped) dates. Bare "broaden it"
      // carries old filters and drops dates; "broaden it for 2 weeks"
      // carries them into the new window.
      if (broadenHit) {
        const carried = state.filters || {};
        return {
          queryIntent: aggregationType,
          filters: {
            ...(result.filters || {}),
            modes: carried.modes || [],
            categories: carried.categories || [],
            sheets:
              (result.filters?.sheets?.length || 0) > 0
                ? result.filters.sheets
                : carried.sheets || [],
          },
          aggregation,
          timeRange: {
            dateFrom: result.filters?.dateFrom ?? null,
            dateTo: result.filters?.dateTo ?? null,
          },
          balanceRequested: false,
          chartRequested: !!result.chartRequested,
          chartType: result.chartType || null,
          detailsRequested: !!result.wantsDetails,
          // Broaden widens everything: no named-month balance scoping.
          monthExplicit: false,
          ...countLlm(state, result.usage),
        };
      }

      return {
        queryIntent: aggregationType,
        filters,
        aggregation,
        timeRange: {
          dateFrom: result.filters.dateFrom,
          dateTo: result.filters.dateTo,
        },
        balanceRequested,
        chartRequested: !!result.chartRequested,
        chartType: result.chartType || null,
        // Row-detail shaping only — never changes filters/aggregation.
        detailsRequested: !!result.wantsDetails,
        // Terminology WORDS vs transactions: a list request routes away
        // from retrieval entirely (see routeAfterInterpret).
        terminologyListRequested: result.terminologyList || null,
        // Assumed-scope disclosure ("no period → this month"); null keeps
        // prior turns' notes untouched downstream.
        queryNote,
        // Explicitly-named month (pre-default LLM sheets): drives
        // month-scoped balance reads downstream.
        monthExplicit: explicitMonthSheets(result.filters?.sheets).length > 0,
        ...countLlm(state, result.usage),
      };
    },

    retrieveTransactions: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log('Retrieving transactions');

      // Pass allowedToolCodes so the executor enforces the DB tool allow-list.
      // Merge timeRange dates into filters as a fallback (the tool reads
      // filters only) and forward the aggregation request for deterministic math.
      const filters = {
        ...(state.filters || {}),
        dateFrom: state.filters?.dateFrom ?? state.timeRange?.dateFrom ?? undefined,
        dateTo: state.filters?.dateTo ?? state.timeRange?.dateTo ?? undefined,
      };
      const result = await toolExecutor.execute(
        'query_transactions',
        {
          filters,
          ...(state.aggregation ? { aggregation: state.aggregation } : {}),
          // Balance questions also fetch authoritative sheet balances
          // (last-row running balances — never recomputed from rows).
          ...(state.balanceRequested ? { includeBalances: true } : {}),
          // Explicitly-named month → that month's own closings downstream.
          ...(state.monthExplicit ? { monthExplicit: true } : {}),
        },
        allowedToolCodes,
      );

      return {
        retrievedTransactions: orderForAnswer(result.transactions || []),
        retrievalCount:
          result.aggregation?.count ?? result.count ?? result.transactions?.length ?? 0,
        retrievedBalances: result.balances || null,
        ...countTool(state),
      };
    },

    validateQueryResult: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log(`Validating query result: ${state.retrievalCount || 0} transactions retrieved`);

      const count = state.retrievalCount || 0;
      const classificationConfidence = state.classificationConfidence || 0;
      const hasCategoryFilter =
        (state.filters?.categories?.length || 0) > 0;

      // Balance answers don't depend on row counts — sheet balances are
      // authoritative on their own.
      if (state.retrievedBalances) {
        return {
          queryResultStatus: 'SUFFICIENT',
          queryResultType: 'BALANCE',
        };
      }

      // Zero hits are answered honestly ("none in that scope — broaden or
      // leave it?"); the answer prompt carries the ask. NEVER silently drop
      // the user's dates/modes/categories to manufacture rows — different
      // scope is a different question, and widening needs the user's word
      // (see broaden-carry in interpretQuery). No confidence carve-outs, no
      // category carve-outs: an empty book section is a legitimate answer.
      // The broaden offer goes outstanding: a bare "yes" next turn consumes
      // it (broaden_previous); anything else clears it at its entry node.
      if (count === 0) {
        return {
          queryResultStatus: 'SUFFICIENT',
          queryResultType: 'ZERO_LEGITIMATE',
          broadenOffered: true,
        };
      }

      // Too many rows to answer usefully: cap at the newest 100 (bounded
      // retry preserved for structure, transform applies the cap + note).
      if (
        count > 100 &&
        (state.transformationAttempt || 0) <
          EXPENSE_CONFIG.MAX_QUERY_TRANSFORMATIONS
      ) {
        return {
          queryResultStatus: 'INSUFFICIENT',
          insufficiencyReason: 'TOO_BROAD',
        };
      }

      // Sufficient (or max attempts reached)
      return {
        queryResultStatus: 'SUFFICIENT',
        queryResultType: 'SUCCESS',
      };
    },

    broaden_previous: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      // Broaden consent CONSUMED: re-run previous scope dateless AND
      // sheetless (modes, categories, limit and aggregation intent all
      // preserved). "Yes" after a zero-hit means ALL transactions — keeping
      // sheets would silently keep the old scope (and the tool would re-add
      // month dates for month sheets), defeating the consent.
      // Terminates: afterwards there is nothing left to drop, so a further
      // "yes" finds no widenable scope and falls through to classification.
      const prior = state.filters || {};
      logger.log('Broaden consent consumed — re-running all-time (dates and sheets dropped)');
      return {
        filters: {
          ...prior,
          sheets: null,
          dateFrom: null,
          dateTo: null,
        },
        timeRange: { dateFrom: null, dateTo: null },
        queryNote: 'Broadened to all dates on your confirmation.',
        broadenOffered: false,
        ...userEntry(state),
      };
    },

    transformQuery: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      const attempt = state.transformationAttempt || 0;
      logger.log(`Transforming query (attempt ${attempt})`);

      // The ONLY transform left is the too-broad cap: show the newest 100
      // with a disclosed note. Constraint-dropping (dates/modes/categories)
      // was removed deliberately — silently answering a wider question than
      // asked is worse than answering "none found".
      const filters = { ...(state.filters || {}) };
      let queryNote: string | null = state.queryNote || null;

      if (state.insufficiencyReason === 'TOO_BROAD') {
        filters.limit = 100;
        queryNote =
          queryNote || 'Too many matches — showing the newest 100.';
      }

      return {
        filters,
        transformationAttempt: attempt + 1,
        queryNote,
      };
    },

    read_terminology_lists: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log('Reading terminology word lists');
      const result = await toolExecutor.execute(
        'read_terminology',
        {},
        allowedToolCodes,
      );
      return {
        terminologyLists: {
          forHome: result.forHome || [],
          personal: result.personal || [],
          wishlist: result.wishlist || [],
        },
        ...countTool(state),
      };
    },

    generate_terminology_answer: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      // No LLM: a word list has exactly one correct rendering (the user's
      // own words). Deterministic, stable across turns, zero cost.
      const text = formatTerminologyLists(
        state.terminologyLists,
        state.terminologyListRequested,
      );
      return {
        ...assistantReply(state, text),
        workflowMode: WorkflowMode.IDLE,
        unknownAttempts: 0,
      };
    },

    generateAnswer: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log('Generating answer via LLM');

      // Call real LLM — uses workflowPrompt from agent_workflows.prompt (DB)
      // This is GENERIC: the prompt field drives domain context, not hardcoded logic
      const details =
        !!state.detailsRequested || state.queryIntent === 'DETAIL_LIST';
      // Column scoping is deterministic and meaning-based, not example-based:
      // a query restricting the answer to descriptions ("description only",
      // "just the reasons") lists one description per line and NOTHING else
      // — no amounts, modes, dates, totals or breakdowns.
      const detailScope = detailScopeFor(state.message, details);
      const result = await answerGenerator.generate({
        transactions: state.retrievedTransactions || [],
        queryIntent: state.queryIntent || 'unknown',
        workflowPrompt,
        count: state.retrievalCount || 0,
        note: state.queryNote || undefined,
        balances: state.retrievedBalances || undefined,
        balanceModes:
          state.filters?.modes && state.filters.modes.length > 0
            ? state.filters.modes
            : null,
        details,
        maxRows: details ? EXPENSE_CONFIG.MAX_ROW_ENUMERATION : 20,
        detailScope,
      });

      // Assumed-scope disclosure is guaranteed, not LLM-dependent: when the
      // turn carried a retrieval note (no-period default, broaden, too-broad
      // cap) and the draft doesn't already carry its essence, append it
      // verbatim. The user must always see WHAT scope was actually computed.
      let finalText = result.text;
      if (state.queryNote) {
        const norm = (s: string) =>
          s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const essence = norm(state.queryNote).slice(0, 30);
        if (essence && !norm(finalText).includes(essence)) {
          finalText = `${finalText}\n\nNote: ${state.queryNote}`;
        }
      }

      return {
        generatedAnswer: finalText,
        includesAggregation: result.hasNumbers,
        ...countLlm(state, result.usage),
      };
    },

    validateAnswer: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log('Validating generated answer');

      // Shared details gate (used by the balance branch for combined
      // questions and by the numbers gate below): null when details don't
      // apply or rows are all present, otherwise the specific miss to feed
      // back. Defined first — both branches below call it.
      const detailsMode =
        !!state.detailsRequested || state.queryIntent === 'DETAIL_LIST';
      const rowCount = state.retrievalCount || 0;
      const detailsMiss = (): string | null => {
        if (
          !detailsMode ||
          rowCount === 0 ||
          rowCount > EXPENSE_CONFIG.MAX_ROW_ENUMERATION
        ) {
          return null;
        }
        // Substance check, paraphrase-tolerant: the old verbatim-includes
        // test forced robotic echoes ("…in WITHDRAW MONEY… (mode: PHONEPAY)").
        // Now each row passes when (a) at least half its significant words
        // (4+ chars) appear, and (b) its amount digits appear. Paraphrase
        // welcome, facts mandatory.
        const flatText = (state.generatedAnswer || '').toLowerCase();
        const flatNums = ` ${(state.generatedAnswer || '').replace(/[^0-9]/g, ' ')} `;
        const missing = (state.retrievedTransactions || [])
          .filter((t) => String(t?.description || '').trim() !== '')
          .filter((t) => {
            const words = [
              ...new Set(
                String(t.description)
                  .toUpperCase()
                  .split(/[^A-Z0-9]+/)
                  .filter((w) => w.length >= 4),
              ),
            ];
            const hit = words.filter((w) =>
              flatText.includes(w.toLowerCase()),
            );
            if (hit.length < Math.ceil(words.length / 2)) return true;
            const amtNum =
              Number(t.debit) || Number(t.credit) || Number(t.amount) || 0;
            if (
              amtNum > 0 &&
              !flatNums.includes(` ${Math.round(amtNum)} `)
            ) {
              return true;
            }
            return false;
          })
          .map((t) => String(t.description));
        if (
          missing.length === 0 &&
          (state.generatedAnswer || '').length > 20
        ) {
          // Column scopes ("desc only", "desc and money only") forbid
          // everything but the per-row lines: a totals/breakdown tail is a
          // scope leak — regenerate without it (bounded, like all regens).
          const scope = detailScopeFor(state.message, detailsMode);
          if (
            (scope === 'descriptions-only' ||
              scope === 'descriptions-and-amounts') &&
            /(total|net position|per-mode|breakdown|\bdebit\b|\bcredit\b)/i.test(
              state.generatedAnswer || '',
            )
          ) {
            return (
              `Output ONLY the per-row lines (description` +
              (scope === 'descriptions-and-amounts' ? ' and amount' : '') +
              `, one per line) — remove every totals, per-mode and ` +
              `breakdown line; they violate the requested columns.`
            );
          }
          return null;
        }
        // Imperative and unquotable: earlier "N missing (e.g. X)" phrasing
        // was narrated back ("X is missing from the retrieved rows").
        // Column scopes enumerate rows ONLY — no totals tail invited.
        // Rewrite discipline (all details regens): the previous draft is
        // DISCARDED, not extended — missed rows were APPENDED below ordered
        // rows, which is exactly the jumble ("ordered block, then stragglers")
        // the owner caught. The replacement lists EVERY row in the payload's
        // given order (newest-first for last/latest queries), one per line.
        const scope = detailScopeFor(state.message, detailsMode);
        if (
          scope === 'descriptions-only' ||
          scope === 'descriptions-and-amounts'
        ) {
          return (
            `DISCARD the previous draft entirely. Re-list EVERY row from the ` +
            `payload in its given order, one per line with description` +
            (scope === 'descriptions-and-amounts' ? ' and amount' : '') +
            ` and NOTHING else — no totals, no breakdowns, no appended extras.`
          );
        }
        return (
          `DISCARD the previous draft entirely. Re-list EVERY row from the ` +
          `payload in its given order, one per line with description and ` +
          `amount; then the one-line totals summary. Never append missing ` +
          `rows below an old draft — always replace the whole answer.`
        );
      };

      // Deterministic balance check: for balance questions the reply MUST
      // contain every expected sheet-balance figure. The LLM was given a
      // mandatory lead sentence — if the numbers are absent it disobeyed,
      // so regenerate (bounded) instead of serving recomputed sums as truth.
      if (state.balanceRequested && state.retrievedBalances) {
        const modes =
          state.filters?.modes && state.filters.modes.length > 0
            ? (state.filters.modes as string[]).map((m: string) => normalizeModeLabel(m))
            : Object.keys(state.retrievedBalances);
        const flattened = (state.generatedAnswer || '').replace(/,/g, '');
        const missing = modes.filter((mode: string) => {
          const value = state.retrievedBalances[mode];
          if (value === null || value === undefined) return false;
          const digits = String(value).replace(/,/g, '');
          return !new RegExp(`\\b${escapeRegExp(digits)}\\b`).test(flattened);
        });
        if (missing.length > 0) {
          logger.warn(
            `Answer omits sheet balance(s) for: ${missing.join(', ')} — regenerating`,
          );
          if (
            (state.regenerationAttempt || 0) >=
            EXPENSE_CONFIG.MAX_ANSWER_REGENERATIONS
          ) {
            // Bounded: fall back to a deterministic balance sentence built
            // from the sheet values — truth survives LLM disobedience.
            return {
              answerStatus: 'SATISFACTORY',
              lastResponse: deterministicBalanceText(
                state.retrievedBalances,
                state.filters?.modes,
              ),
            };
          }
          return {
            answerStatus: 'UNSATISFACTORY',
            answerFeedback: `Missing sheet balance(s) for ${missing.join(', ')} — start with the mandatory balance sentence`,
          };
        }
        // Figures present — but for COMBINED questions (details also asked)
        // a balances-only reply drops half the query. Demand the rows too;
        // anything missing regenerates with the specific miss named.
        const combinedMiss = detailsMiss();
        if (combinedMiss !== null) {
          logger.warn(`Combined answer omits rows — regenerating: ${combinedMiss}`);
          if (
            (state.regenerationAttempt || 0) >=
            EXPENSE_CONFIG.MAX_ANSWER_REGENERATIONS
          ) {
            // Bounded: serve the figures-correct best effort as-is.
            const keepWaitingBalance =
              state.workflowMode === WorkflowMode.PENDING_CONFIRMATION ||
              state.workflowMode === WorkflowMode.AWAITING_CLARIFICATION;
            return {
              answerStatus: 'SATISFACTORY',
              ...assistantReply(state, state.generatedAnswer || 'No answer generated.'),
              workflowMode: keepWaitingBalance ? state.workflowMode : WorkflowMode.IDLE,
              unknownAttempts: 0,
            };
          }
          return {
            answerStatus: 'UNSATISFACTORY',
            answerFeedback: combinedMiss,
          };
        }
        // Figures present — plus the combined total when the query asks for
        // one (meaning-based: total/sum/altogether/combined; "total X
        // balance" names the figure itself and is excluded). Same
        // deterministic digits discipline as the balance check.
        const asksTotal = asksCombinedTotal(state.message || '');
        let combinedMissing = false;
        if (asksTotal && state.retrievedBalances) {
          // Scoped like the lead: only ASKED modes sum (a wallet the user
          // didn't ask about must not leak into their total).
          const combined = sumWantedBalances(
            state.retrievedBalances,
            state.filters?.modes,
          );
          const digits = String(combined).replace(/,/g, '');
          combinedMissing = !new RegExp(
            `\\b${escapeRegExp(digits)}\\b`,
          ).test((state.generatedAnswer || '').replace(/,/g, ''));
          if (combinedMissing) {
            logger.warn(
              `Answer omits combined total ${digits} — regenerating`,
            );
          }
        }
        if (combinedMissing) {
          if (
            (state.regenerationAttempt || 0) >=
            EXPENSE_CONFIG.MAX_ANSWER_REGENERATIONS
          ) {
            const keepWaitingBalance =
              state.workflowMode === WorkflowMode.PENDING_CONFIRMATION ||
              state.workflowMode === WorkflowMode.AWAITING_CLARIFICATION;
            return {
              answerStatus: 'SATISFACTORY',
              ...assistantReply(
                state,
                `${state.generatedAnswer} Combined total: ₹${sumWantedBalances(
                  state.retrievedBalances || {},
                  state.filters?.modes,
                ).toLocaleString('en-IN')}.`,
              ),
              workflowMode: keepWaitingBalance ? state.workflowMode : WorkflowMode.IDLE,
              unknownAttempts: 0,
            };
          }
          return {
            answerStatus: 'UNSATISFACTORY',
            answerFeedback:
              'Append the combined-total line verbatim after the balances.',
          };
        }
        const keepWaitingBalance =
          state.workflowMode === WorkflowMode.PENDING_CONFIRMATION ||
          state.workflowMode === WorkflowMode.AWAITING_CLARIFICATION;
        return {
          answerStatus: 'SATISFACTORY',
          ...assistantReply(state, state.generatedAnswer || 'No answer generated.'),
          workflowMode: keepWaitingBalance ? state.workflowMode : WorkflowMode.IDLE,
          unknownAttempts: 0,
        };
      }

      const satisfactoryBase =
        state.generatedAnswer &&
        state.generatedAnswer.length > 20 &&
        (state.includesAggregation || state.retrievalCount === 0);

      // Row-detail answers are satisfactory when every retrieved row is
      // enumerated (descriptions present) — totals are a bonus, not a
      // requirement. Without this branch the numbers-only gate below vetoes
      // exactly the descriptive answers the user asked for. Capped: above
      // MAX_ROW_ENUMERATION the totals gate applies (listing hundreds of
      // rows costs more than it is worth).
      let satisfactory = satisfactoryBase;
      let feedback = 'Too vague, needs numerical precision';
      const miss = detailsMiss();
      if (
        miss === null &&
        detailsMode &&
        rowCount > 0 &&
        rowCount <= EXPENSE_CONFIG.MAX_ROW_ENUMERATION
      ) {
        satisfactory = true;
      } else if (miss !== null) {
        satisfactory = false;
        feedback = miss;
      }

      if (
        satisfactory ||
        (state.regenerationAttempt || 0) >=
          EXPENSE_CONFIG.MAX_ANSWER_REGENERATIONS
      ) {
        // Preserve a REAL waiting state: a query answered mid-wait (diverted
        // topic switch) must leave the pending batch/clarification intact so
        // the user can still confirm it afterwards. Only the harmless
        // unknown-state resets to IDLE for clean status.
        const keepWaiting =
          state.workflowMode === WorkflowMode.PENDING_CONFIRMATION ||
          state.workflowMode === WorkflowMode.AWAITING_CLARIFICATION;
        return {
          answerStatus: 'SATISFACTORY',
          ...assistantReply(state, state.generatedAnswer || 'No answer generated.'),
          workflowMode: keepWaiting ? state.workflowMode : WorkflowMode.IDLE,
          unknownAttempts: 0,
        };
      }

      return {
        answerStatus: 'UNSATISFACTORY',
        answerFeedback: feedback,
      };
    },

    regenerateAnswer: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log(
        `Regenerating answer via LLM (attempt ${(state.regenerationAttempt || 0) + 1})`,
      );

      // Call real LLM with feedback about why the previous answer was unsatisfactory
      // workflowPrompt ensures generic domain context from DB, not hardcoded
      const details =
        !!state.detailsRequested || state.queryIntent === 'DETAIL_LIST';
      const result = await answerGenerator.regenerate({
        transactions: state.retrievedTransactions || [],
        queryIntent: state.queryIntent || 'unknown',
        workflowPrompt,
        previousAnswer: state.generatedAnswer || '',
        feedback: state.answerFeedback || 'Answer was too vague',
        note: state.queryNote || undefined,
        balances: state.retrievedBalances || undefined,
        balanceModes:
          state.filters?.modes && state.filters.modes.length > 0
            ? state.filters.modes
            : null,
        details,
        maxRows: details ? EXPENSE_CONFIG.MAX_ROW_ENUMERATION : 20,
        detailScope: detailScopeFor(state.message, details),
      });

      return {
        generatedAnswer: result.text,
        includesAggregation: result.hasNumbers,
        regenerationAttempt: (state.regenerationAttempt || 0) + 1,
        ...countLlm(state, result.usage),
      };
    },

    informUserInsufficient: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log('Informing user of insufficient query results');

      const message = `I couldn't find transactions matching your query after ${state.transformationAttempt || 0} attempts. Try: a different category, broader date range, or check your transaction history.`;

      return {
        ...assistantReply(state, message),
        workflowMode: WorkflowMode.IDLE,
      };
    },

    buildChart: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.log('Building spending chart via generate_chart tool');

      const txns = state.retrievedTransactions || [];
      if (txns.length === 0) {
        return {
          ...assistantReply(
            state,
            'There is no data to chart for that query.',
          ),
          workflowMode: WorkflowMode.IDLE,
        };
      }

      const chart = await renderChartContent(
        { toolExecutor, allowedToolCodes },
        txns,
        state.chartType,
      );

      return {
        chartImage: chart.chartImage,
        ...assistantReply(state, chart.text),
        workflowMode: WorkflowMode.IDLE,
        ...countTool(state),
      };
    },

    // ========================================
    // RECOVERY
    // ========================================

    requestUserClarification: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      const attempts = (state.unknownAttempts || 0) + 1;

      // Bounded UNKNOWN loop: after 2 unrecognized turns, stop asking and
      // say plainly what this bot does. Prevents the infinite
      // "not sure → not sure → …" cycle on gibberish input.
      if (attempts > 2) {
        logger.log('Unknown intent limit reached — closing with guidance');
        return {
          ...assistantReply(
            state,
            "I can only help with expense tracking — logging spending or answering money questions. Try 'spent 500 on groceries via phonepay' or 'how much did I spend this month?'.",
          ),
          workflowMode: WorkflowMode.IDLE,
          unknownAttempts: 0,
        };
      }

      logger.log(`Requesting user clarification for unknown intent (attempt ${attempts})`);

      return {
        ...assistantReply(
          state,
          "I'm not sure what you're asking. Do you want to:\n1. Add a transaction\n2. Check your spending\n3. Something else?",
        ),
        workflowMode: WorkflowMode.AWAITING_USER_CLARIFICATION,
        unknownAttempts: attempts,
      };
      // Node returns → graph reaches END → checkpoint saved → HTTP response sent
    },

    handleError: async (
      state: ExpenseWorkflowStateType,
    ): Promise<Partial<ExpenseWorkflowStateType>> => {
      logger.error(`Error in workflow: ${state.error || 'unknown error'}`);

      return {
        ...assistantReply(state, 'An error occurred. Please try again.'),
        workflowMode: WorkflowMode.IDLE,
        error: state.error,
      };
    },
  };
}

// ========================================
// HELPER FUNCTIONS
// ========================================

// ========================================
// TRANSCRIPT HELPERS
// ========================================

/**
 * Real per-request metering helpers. Every node that calls an LLM or a tool
 * folds +1 call and the actual token usage into checkpointed metadata, so
 * FlowTracking and API responses report measured figures — never zeroes.
 */
function countLlm(
  state: ExpenseWorkflowStateType,
  usage?: LlmUsage | null,
  calls = 1,
): Partial<ExpenseWorkflowStateType> {
  return {
    metadata: {
      ...state.metadata,
      llmCalls: (state.metadata?.llmCalls || 0) + calls,
      tokens: (state.metadata?.tokens || 0) + (usage?.totalTokens || 0),
    },
  };
}

function countTool(
  state: ExpenseWorkflowStateType,
): Partial<ExpenseWorkflowStateType> {
  return {
    metadata: {
      ...state.metadata,
      toolCalls: (state.metadata?.toolCalls || 0) + 1,
    },
  };
}

/**
 * Parse a bare amount reply ("100", "2k", "1,500") without needing the LLM.
 */
function parseAmountReply(reply: string): number | null {
  const text = (reply || '').trim().replace(/,/g, '');
  const k = text.match(/(\d+(?:\.\d+)?)\s*k\b/i);
  if (k) return parseFloat(k[1]) * 1000;
  const n = text.match(/(\d+(?:\.\d+)?)/);
  if (n) {
    const v = parseFloat(n[1]);
    return v > 0 ? v : null;
  }
  return null;
}

/**
 * Split a possibly multi-item message into segments (newline/semicolon).
 * Amounts ("1,000") never contain these separators, so splitting is safe.
 */
function splitBatchSegments(text: string): string[] {
  return (text || '')
    .split(/\r?\n|;/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Sanitize an extractor row into "incomplete but shape-valid" form instead of
 * dropping the whole batch on schema failure. A missing amount (0/null) or
 * an unrecognized mode is a CLARIFICATION slot, not a corrupt row — nuking
 * it destroys sibling rows that parsed perfectly (the amazon line vanished
 * because the siva line lacked an amount). Every incomplete slot is
 * re-derived deterministically by validate_transaction_data and asked
 * about; nothing sanitized can reach the sheet (COMPLETE requires amount>0,
 * non-placeholder description, explicit mode, DEBIT/CREDIT direction, and
 * the tool itself rejects amount<=0).
 */
const SANITIZE_MODES = ['PHONEPAY', 'WALLET', 'MONEY', 'BANK'];
const SANITIZE_DIRECTIONS = ['DEBIT', 'CREDIT'];
function sanitizeExtractedRow(tx: any): any {
  if (!tx || typeof tx !== 'object') return {};
  const amount =
    typeof tx.amount === 'number' && isFinite(tx.amount) && tx.amount > 0
      ? tx.amount
      : null;
  return {
    ...tx,
    date:
      typeof tx.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(tx.date)
        ? tx.date
        : null,
    description:
      typeof tx.description === 'string' && tx.description.trim() !== ''
        ? tx.description
        : '',
    mode: SANITIZE_MODES.includes(tx.mode) ? tx.mode : null,
    amount,
    direction: SANITIZE_DIRECTIONS.includes(tx.direction) ? tx.direction : null,
    suggestedCategory:
      typeof tx.suggestedCategory === 'string' ||
      tx.suggestedCategory === null
        ? (tx.direction === 'CREDIT' ? null : tx.suggestedCategory)
        : null,
  };
}

/**
 * Extraction with deterministic segment fallback. The LLM extractor
 * silently DROPS lines from multi-line batches (a 2-line batch returned 1
 * row — the sibling never entered state, so no merge/validation fix can
 * recover it). Protocol: single call first (today's path, zero change when
 * it returns at least one row per segment); when rows < segments, re-extract
 * EACH segment independently (in order, in parallel) and concatenate, so no
 * line's transaction is ever lost. Segments yielding nothing are omitted
 * (no padded skeletons interrogating polite chatter like "thanks!").
 */
async function extractWithSegmentFallback(
  text: string,
  extractor: { extract: (text: string) => Promise<any> },
): Promise<{
  transactions: any[];
  confidence: number;
  needsClarification: boolean;
  ambiguities: string[];
  usage: LlmUsage;
  calls: number;
}> {
  const first = await extractor.extract(text);
  const segments = splitBatchSegments(text);
  const firstRows = first.transactions || [];
  if (segments.length <= 1 || firstRows.length >= segments.length) {
    return {
      transactions: firstRows,
      confidence: first.confidence || 1.0,
      needsClarification: !!first.needsClarification,
      ambiguities: first.needsClarification
        ? first.ambiguities || ['extractor flagged needsClarification']
        : [],
      usage: first.usage,
      calls: 1,
    };
  }

  logger.warn(
    `Extractor dropped batch lines (${firstRows.length} rows for ${segments.length} segments) — re-extracting per segment`,
  );
  const parts = await Promise.all(
    segments.map((seg) => extractor.extract(seg).catch(() => null)),
  );
  const transactions: any[] = [];
  const ambiguities: string[] = [];
  let needsClarification = false;
  let confidence = 1.0;
  const usage: LlmUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let calls = 0;
  for (const part of parts) {
    if (!part) continue;
    calls++;
    usage.promptTokens += part.usage?.promptTokens || 0;
    usage.completionTokens += part.usage?.completionTokens || 0;
    usage.totalTokens += part.usage?.totalTokens || 0;
    confidence = Math.min(confidence, part.confidence ?? 1.0);
    for (const t of part.transactions || []) transactions.push(t);
    if (part.needsClarification) {
      needsClarification = true;
      ambiguities.push(
        ...(part.ambiguities || ['extractor flagged needsClarification']),
      );
    }
  }
  return { transactions, confidence, needsClarification, ambiguities, usage, calls };
}
/**
 * Record the user's turn in checkpointed transcript state.
 * Returned by the three graph entry nodes (classify_intent for new requests,
 * parse_clarification / parse_edit_or_confirm for resumes) so every invoke
 * appends exactly one user message.
 */
function userEntry(
  state: ExpenseWorkflowStateType,
): Partial<ExpenseWorkflowStateType> {
  return {
    messages: [
      {
        id: `${state.requestId}-user`,
        role: 'user' as const,
        content: state.message,
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

/**
 * Record an assistant turn: sets lastResponse AND appends to the transcript
 * so refresh recovery restores the visible conversation.
 */
function assistantReply(
  state: ExpenseWorkflowStateType,
  text: string,
): Partial<ExpenseWorkflowStateType> {
  return {
    lastResponse: text,
    messages: [
      {
        id: `${state.requestId}-asst`,
        role: 'assistant' as const,
        content: text,
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

/**
 * Deterministic balance-question detector. Backstops the interpreter: if the
 * message asks about balances / how-much-is-there, sheet balances are fetched
 * even when the LLM forgot wantsBalances. Missing a balance answer is worse
 * than an extra free side-effectless read.
 */
const BALANCE_QUESTION_RE =
  /\b(balance|balances|how much (is|are) there|how much .* (left|remaining|at present|right now)|kitna)\b/i;

/**
 * Credit signals: words indicating money came IN. A CREDIT direction is only
 * accepted unchallenged when the user's own message carries one of these.
 * Anything else claiming CREDIT (e.g. a bare "found 200") must be confirmed
 * via the direction question — incoming money is never assumed.
 * NOTE: must cover the direction question's OWN vocabulary ("coming in
 * (income)") — offering words the parser can't hear re-asks forever.
 */
const CREDIT_SIGNALS =
  /\breceived\b|\brefund\b|\bsalary\b|\bstipend\b|\bincome\b|\bincoming\b|\bcoming\s?in\b|\bcredited?\b|\bcashback\b|\brewards?\b|\bpaid\s+back\b|\breturn(ed)?\b.{0,20}\bfrom\b|\breimburs(e|ed|ement)\b|\bchargeback\b|\bgot\b.{0,20}\b(from|back)\b/i;

/**
 * Debit signals: words indicating money went OUT (the common case).
 * NOTE: must cover the direction question's OWN vocabulary ("going out
 * (expense)") — "going out" unmatched means the user's answer, given in the
 * question's words, is ignored and the question repeats.
 */
const DEBIT_SIGNALS =
  /\bpaid\b|\bspent\b|\bbought\b|\bpay\b|\bexpense\b|\bgoing\s?out\b|\boutgoing\b|\bout\b|\bdebit\b|\bdebited\b|\bsent\b|\blent\b|\bwithdraw\b|\breturn(ed)?\b.{0,20}\bto\b/i;

/**
 * Payment-mode keywords for the deterministic ambiguity guard.
 * Whole-word match only (so "cashback" does not count as "cash").
 * NOTE: "savings"/"account" alone are NOT keywords — "akka gave 1500 to
 * savings" must stay a clean single-mode (BANK) extraction.
 */
const MODE_KEYWORDS: Record<string, RegExp> = {
  PHONEPAY: /\b(phone\s?pay|phone\s?pe|phonepe|phnpe|gpay|google\s?pay|upi)\b/i,
  MONEY: /\b(money|cash)\b/i,
  WALLET: /\b(wallet|paytm)\b/i,
  BANK: /\b(bank|savings?|account|card|netbanking|neft|imps)\b/i,
};

/**
 * Transfer-confirm words: the user agreeing their money moves between modes.
 * Meaning-based and generic — never tied to any amount, mode, or past query.
 */
const TRANSFER_CONFIRM_RE =
  /\btransfer(s|red)?\b|\bmoved?\b|\bshift(s|ed|ing)?\b/i;

/**
 * Order candidate modes by first keyword appearance in a text (reply order =
 * the user's own FROM → TO when they name both). Unknown-position modes drop.
 */
function modeOrderInText(text: string, modes: string[]): string[] {
  const scored = modes.map((m) => {
    const re = (MODE_KEYWORDS as Record<string, RegExp>)[m];
    const hit = re ? text.match(re) : null;
    return {
      m,
      idx:
        hit && hit.index !== undefined && hit.index !== null
          ? hit.index
          : Infinity,
    };
  });
  return scored
    .filter((s) => s.idx !== Infinity)
    .sort((a, b) => a.idx - b.idx)
    .map((s) => s.m);
}

/**
 * Parse a transfer-fork reply into source→dest roles. A reply naming both
 * modes in order resolves roles by that order ("bank to phonepe" →
 * BANK→PHONEPAY). Anything less (transfer words with <2 modes, single mode,
 * junk) returns null and the normal single-mode path handles it — roles are
 * never guessed.
 */
function parseTransferReply(
  reply: string,
  modes: string[],
): { source: string; dest: string } | null {
  const named = modeOrderInText(reply, modes);
  if (named.length >= 2) {
    return { source: named[0], dest: named[1] };
  }
  return null;
}

/**
 * Which distinct payment modes does the raw user message name?
 * 0 = none mentioned (extractor default applies), 1 = unambiguous,
 * 2+ = ambiguous → validate_transaction_data forces clarification.
 * "X account" belongs to X: "phone pe account" is PHONEPAY's account, not a
 * bank signal — the bare-"account" BANK hit yields when an app/wallet word
 * sits next to "account". Bare "account" alone still counts as BANK.
 */
function detectMentionedModes(message: string): string[] {
  const found = Object.entries(MODE_KEYWORDS)
    .filter(([, re]) => re.test(message))
    .map(([mode]) => mode);
  if (
    found.includes('BANK') &&
    /(phone\s?pe|phone\s?pay|phonepe|phnpe|upi|gpay|google\s?pay|wallet|paytm)\s+(accounts?|acc\b)/i.test(
      message,
    )
  ) {
    return found.filter((m) => m !== 'BANK');
  }
  // Funds-word demotion: bare "money"/"cash" as the THING MOVING is not a
  // mode claim when another mode is present ("money returned ... on phonepe"
  // moves funds via PHONEPAY — it is not a cash payment). "money"/"cash"
  // still counts when amount-attached ("1420 cash", "cash 1420") or
  // instrument-marked ("by cash", "in cash", "with money", "via cash"):
  // "100 cash by phonepe" stays genuinely ambiguous and still asks.
  if (
    found.includes('MONEY') &&
    found.length > 1 &&
    !/(\d+\s*(rs|₹|inr|k)?\s*(money|cash)\b|\b(money|cash)\s*\d+|\b(by|via|with|through|in|using)\s+(money|cash)\b)/i.test(
      message,
    )
  ) {
    return found.filter((m) => m !== 'MONEY');
  }
  return found;
}

/**
 * Canonical mode names, tolerant of user spelling variants (phnpe/phonepe/
 * phonepay/gpay/upi → PHONEPAY, paytm → WALLET, cash → MONEY). The extractor
 * schema constrains output to canonical modes already; this tolerates drift.
 * Unknown words yield null (never invented).
 */
const TRANSFER_MODE_ALIASES: Record<string, string> = {
  PHONEPAY: 'PHONEPAY',
  PHONEPE: 'PHONEPAY',
  PHNPE: 'PHONEPAY',
  GPAY: 'PHONEPAY',
  GOOGLEPAY: 'PHONEPAY',
  UPI: 'PHONEPAY',
  WALLET: 'WALLET',
  PAYTM: 'WALLET',
  MONEY: 'MONEY',
  CASH: 'MONEY',
  BANK: 'BANK',
};

function canonicalModeName(value: unknown): string | null {
  const norm = normalizeModeLabel(value);
  return TRANSFER_MODE_ALIASES[norm] ?? null;
}

/**
 * Structural check on an LLM transfer claim: both roles canonical AND
 * distinct. Intent stays the LLM's alone — this only rejects malformed
 * claims (same mode twice, unknown words). Reads the flat transferSource/
 * transferDest pair (and tolerates the legacy {sourceMode, destMode} object
 * shape). Nulls and non-objects fail.
 */
function validTransferRoles(
  row: unknown,
): { source: string; dest: string } | null {
  const r = (row || {}) as any;
  const rawSource = r.transferSource ?? r.transfer?.sourceMode ?? null;
  const rawDest = r.transferDest ?? r.transfer?.destMode ?? null;
  const source = canonicalModeName(rawSource);
  const dest = canonicalModeName(rawDest);
  if (!source || !dest || source === dest) {
    return null;
  }
  return { source, dest };
}

/**
 * Expand transfer-claimed rows into leg pairs (DEBIT source + CREDIT dest,
 * same amount/date/description, movement category forced null — a transfer is
 * relocation, not spending; the write path's terminology fallback still
 * applies). Parent rows are REPLACED (re-validation sees legs with no claim,
 * so expansion never doubles). Malformed claims are stripped and the row
 * takes the normal direct path. Legs share a content-derived group id for
 * confirm display; leg order is OUT-then-IN (debit first).
 */
function expandTransferRows(rows: any[]): { rows: any[]; expanded: boolean } {
  let expanded = false;
  const out: any[] = [];
  logger.log(
    `Transfer scan on ${rows.length} row(s): ${JSON.stringify(
      rows.map((r: any, i: number) => ({
        i,
        tSrc: r?.transferSource ?? r?.transfer?.sourceMode ?? null,
        tDst: r?.transferDest ?? r?.transfer?.destMode ?? null,
        desc: typeof r?.description === 'string' ? r.description.slice(0, 40) : r?.description,
        mode: r?.mode ?? null,
        dir: r?.direction ?? null,
        leg: !!r?.transferLeg,
      })),
    )}`,
  );
  rows.forEach((row, i) => {
    // sourceLine pins every row (legs included) to its origin batch line so
    // per-item checks survive expansion (5 lines → 8 rows breaks naive
    // index alignment, and whole-message mode counting would then strip
    // every settled single, e.g. a stipend line, as "ambiguous"). Stamps are
    // written ONCE — re-validation must never renumber them to the expanded
    // positions, or legs drift to the wrong home lines.
    const lineOf = (r: any): number =>
      typeof r?.sourceLine === 'number' ? r.sourceLine : i;
    const hasClaim =
      (row as any)?.transferSource != null ||
      (row as any)?.transferDest != null ||
      (row as any)?.transfer != null;
    if (!hasClaim) {
      out.push({ ...(row as any), sourceLine: lineOf(row) });
      return;
    }
    const roles = validTransferRoles(row);
    if (!roles || !(row.amount > 0)) {
      logger.warn(
        `Transfer claim rejected (structural): row ${i} source=${JSON.stringify((row as any)?.transferSource ?? (row as any)?.transfer?.sourceMode)} dest=${JSON.stringify((row as any)?.transferDest ?? (row as any)?.transfer?.destMode)} amount=${row.amount} — row takes the normal direct path`,
      );
      const cleaned = { ...(row as any), sourceLine: lineOf(row) };
      delete (cleaned as any).transfer;
      delete (cleaned as any).transferSource;
      delete (cleaned as any).transferDest;
      out.push(cleaned);
      return;
    }
    expanded = true;
    const base = { ...(row as any) };
    delete (base as any).transfer;
    delete (base as any).transferSource;
    delete (base as any).transferDest;
    const parentLine = lineOf(row);
    // Group id binds roles+amount+date+origin line (stable across
    // re-validation) plus expansion position (disambiguates two identical
    // transfer lines in one batch).
    const group = `transfer:${roles.source}>${roles.dest}:${base.amount}:${base.date || ''}:${parentLine}:${i}`;
    out.push({
      ...base,
      mode: roles.source,
      direction: 'DEBIT',
      suggestedCategory: null,
      transferLeg: true,
      transferRole: 'OUT',
      transferFrom: roles.source,
      transferTo: roles.dest,
      transferGroup: group,
      sourceLine: parentLine,
    });
    out.push({
      ...base,
      mode: roles.dest,
      direction: 'CREDIT',
      suggestedCategory: null,
      transferLeg: true,
      transferRole: 'IN',
      transferFrom: roles.source,
      transferTo: roles.dest,
      transferGroup: group,
      sourceLine: parentLine,
    });
  });
  return { rows: out, expanded };
}

/**
 * Anti-assumption rule: a mode counts as given ONLY if the user's own message
 * names exactly that one mode. An extractor default (e.g. MONEY for a message
 * that never mentions money) is NOT consent — it stays missing until the user
 * confirms it. "Who told you I paid by money" must be impossible.
 */
function isExplicitMode(txnMode: unknown, mentionedModes: string[]): boolean {
  return (
    mentionedModes.length === 1 &&
    normalizeModeLabel(txnMode) === mentionedModes[0]
  );
}

/**
 * Single-field emptiness test for one batch row — mirrors the validation
 * rules above. Used to target clarification questions/merges at the exact
 * (field, item) still missing instead of treating the batch as one slot.
 */
function rowMissingField(row: any, field: string): boolean {
  if (!row) return true;
  if (field === 'amount') return !(row.amount > 0);
  if (field === 'description') return isGenericDescription(row.description);
  if (field === 'mode') return !row.mode;
  if (field === 'direction')
    return row.direction !== 'DEBIT' && row.direction !== 'CREDIT';
  return false;
}

/**
 * Full validation-mirror reasons for one row: the EXACT predicates the
 * validator applies (explicit/established mode, signaled credit). The
 * question-targeting MUST use these — not the lax value-absence check —
 * or validator and targeter disagree: the validator flags row 2's
 * unsignaled CREDIT while the targeter sees "has a value" on every row,
 * defaults to row 0, and row 0's answered question repeats forever.
 */
interface RowProbe {
  /** modes named for this item in the current message (or whole message) */
  itemModes: string[];
  /** modes named for this item in the ORIGINAL message's home line */
  homeModes: string[];
  /** modes named in EARLIER replies that filled this row (accumulated) */
  answeredModes: string[];
  /** text searched for credit signals: reply + original + this row's answers */
  signalText: string;
}

function rowMissingReasons(txn: any, probe: RowProbe): string[] {
  const out: string[] = [];
  if (!txn) return ['amount', 'description', 'mode', 'direction'];
  if (!(txn.amount > 0)) out.push('amount');
  if (isGenericDescription(txn.description)) out.push('description');
  // Established = stated in the home line OR in an earlier reply that
  // filled THIS row. Without the second clause, answering row 0's mode in
  // turn 2 gets re-dirtied by turn 3's direction answer (the reply-only
  // message justifies one slot, so every settled row looks guessed again).
  const normMode = normalizeModeLabel(txn.mode);
  const established =
    !!txn.mode &&
    ((probe.homeModes.length === 1 && normMode === probe.homeModes[0]) ||
      (probe.answeredModes.length > 0 &&
        probe.answeredModes.includes(normMode)));
  // Transfer legs carry LLM-resolved roles (verified structural): their mode
  // is settled by construction, never re-asked.
  if (
    !txn.mode ||
    !(
      established ||
      isExplicitMode(txn.mode, probe.itemModes) ||
      !!txn.transferLeg
    )
  ) {
    out.push('mode');
  }
  // Same for direction: a transfer leg's DEBIT/CREDIT comes from its role
  // (OUT pays, IN receives) — no credit-signal hunt on the message.
  if (
    txn.direction !== 'DEBIT' &&
    !(
      (txn.direction === 'CREDIT' &&
        CREDIT_SIGNALS.test(probe.signalText)) ||
      (!!txn.transferLeg && txn.direction === 'CREDIT')
    )
  ) {
    out.push('direction');
  }
  return out;
}

/**
 * Build per-row probes shared by validator and question-targeter (same
 * inputs → same verdicts by construction; they must never disagree).
 */
function buildRowProbes(
  state: ExpenseWorkflowStateType,
  rows: any[],
): RowProbe[] {
  const messageLines = splitBatchSegments(state.message || '');
  const perItem = rows.length > 0 && messageLines.length === rows.length;
  const wholeModes = detectMentionedModes(state.message || '');
  const ctx = state.pendingClarificationContext || {};
  const ctxOrig: string = ctx.originalMessage || '';
  const homeLines = splitBatchSegments(ctxOrig);
  const homePerItem = rows.length > 0 && homeLines.length === rows.length;
  const homeWhole = ctxOrig ? detectMentionedModes(ctxOrig) : [];
  const filledMap: Record<number, string> = ctx.filledByAnswer || {};
  // sourceLine-aware mapping: transfer expansion changes row counts (5 lines
  // → 8 rows), which breaks naive index alignment AND the count-equality
  // per-item gates. Rows stamped with their origin line resolve against that
  // line instead — a settled single (stipend line → [BANK]) stays settled
  // instead of being re-judged against the whole multi-mode message. Rows
  // without stamps (pre-expansion flows) take the exact legacy path below.
  const stamped = rows.some(
    (r: any) => typeof r?.sourceLine === 'number',
  );
  return rows.map((row: any, i: number) => {
    const answered = filledMap[i] || '';
    if (stamped) {
      const s = (row as any)?.sourceLine;
      const line =
        typeof s === 'number' && s >= 0 && s < messageLines.length
          ? messageLines[s]
          : null;
      const home =
        typeof s === 'number' && s >= 0 && s < homeLines.length
          ? homeLines[s]
          : null;
      return {
        itemModes: line ? detectMentionedModes(line) : wholeModes,
        homeModes: home
          ? detectMentionedModes(home)
          : ctxOrig
            ? homeWhole
            : line
              ? detectMentionedModes(line)
              : wholeModes,
        answeredModes: answered ? detectMentionedModes(answered) : [],
        signalText: `${state.message || ''} ${ctxOrig} ${answered}`,
      };
    }
    return {
      itemModes: perItem ? detectMentionedModes(messageLines[i]) : wholeModes,
      homeModes: homePerItem
        ? detectMentionedModes(homeLines[i])
        : homeWhole,
      answeredModes: answered ? detectMentionedModes(answered) : [],
      signalText: `${state.message || ''} ${ctxOrig} ${answered}`,
    };
  });
}

/**
 * Anti-assumption rule for descriptions: empty or LLM-invented placeholders
 * ("unspecified transaction") are missing — the user must say what it was for.
 */
function isGenericDescription(desc: unknown): boolean {
  if (!desc || typeof desc !== 'string' || desc.trim() === '') return true;
  const t = desc.trim();
  return (
    /^(unspecified|unknown|n\/a|none|misc|miscellaneous)\b/i.test(t) ||
    /^(transaction|payment|expense)s?$/i.test(t)
  );
}

/**
 * Escape a string for literal RegExp use.
 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Month names explicitly present in an LLM-emitted sheets list (UPPER).
 * Detects user-named months BEFORE any default scope is applied.
 */
function explicitMonthSheets(sheets: unknown): string[] {
  const months = [
    'JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE',
    'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER',
  ];
  if (!Array.isArray(sheets)) {
    return [];
  }
  return sheets
    .map((s) => String(s).toUpperCase())
    .filter((s) => months.includes(s));
}

/**
 * No-period default (owner's standing instruction): a transaction question
 * with NO date frame and NO sheet scope means the CURRENT month — never
 * all-time ("just transactions" in september is september, not the whole
 * book). Mutates and returns the passed filters plus a disclosure note.
 * Exempt: latest-only lookups (limit, no other scope — newest ever), and
 * balance-led turns without row details (balances are global current by
 * definition). Consent-broadened ("yes") turns bypass interpretation, so
 * widened scope stays widened.
 */
function applyNoPeriodDefault(
  filters: any,
  opts: { aggregation: any; balanceRequested: boolean; wantsDetails: boolean },
): { queryNote: string | null } {
  const now = new Date();
  const months = [
    'JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE',
    'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER',
  ];
  const cur = months[now.getMonth()];
  const title = cur.charAt(0) + cur.slice(1).toLowerCase();
  const noDates = !filters.dateFrom && !filters.dateTo;
  const noSheets = !filters.sheets || filters.sheets.length === 0;
  const hasOtherScope =
    (filters.modes?.length || 0) > 0 ||
    (filters.categories?.length || 0) > 0 ||
    !!filters.descriptionContains ||
    (filters.tags?.length || 0) > 0;
  const latestOnly =
    (filters.limit ?? null) !== null && !hasOtherScope && !opts.aggregation;
  const balanceLedNoDetails =
    opts.balanceRequested && !opts.aggregation && !opts.wantsDetails;
  if (!(noDates && noSheets) || latestOnly || balanceLedNoDetails) {
    return { queryNote: null };
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const mm = pad(now.getMonth() + 1);
  filters.dateFrom = `${now.getFullYear()}-${mm}-01`;
  filters.dateTo = `${now.getFullYear()}-${mm}-${pad(lastDay)}`;
  filters.sheets = [cur, 'CASH TRACKER'];
  return {
    queryNote: `No period mentioned — showing ${title} ${now.getFullYear()} (this month).`,
  };
}

/**
 * Answer order for row-detail turns: ALWAYS newest-first. Reads arrive grouped
 * by sheet (month-sheet block, then CASH TRACKER block), so any multi-sheet
 * answer without sorting jumbles dates ("past 3 days" ended with September-21
 * bank rows below September-23 rows). One rule, no per-query special cases:
 * details list newest-first, totals still run over the full set. Returns a NEW
 * array — never mutates state in place. Same-day ties keep stable sheet order
 * (deterministic); undated rows sink last.
 */
function orderForAnswer(transactions: any[]): any[] {
  if (!Array.isArray(transactions) || transactions.length < 2) {
    return transactions;
  }
  const timeOf = (t: any): number => {
    const d = t?.date instanceof Date ? t.date : new Date(t?.date);
    const ms = d instanceof Date ? d.getTime() : NaN;
    return isNaN(ms) ? -Infinity : ms;
  };
  return [...transactions].sort((a, b) => timeOf(b) - timeOf(a));
}

/**
 * Deterministic detail-column scoping. A query restricting the answer to
 * descriptions ("description only", "just the reasons") is answered with one
 * description per line and NOTHING else; "desc and money/amount only" yields
 * description + amount per line and NOTHING else. Meaning-based (restrictor +
 * column words), never example-based.
 */
function detailScopeFor(message: unknown, details: boolean): string | null {
  if (!details) return null;
  const text = String(message || '');
  const restrictor = /\b(only|just)\b/i.test(text);
  const descWords = /\bdesc(riptions?)?\b/i.test(text);
  const amountWords = /\b(amounts?|money|rupees?|\brs\b|₹|inr)\b/i.test(text);
  if (restrictor && descWords && amountWords) {
    return 'descriptions-and-amounts';
  }
  if (descWords && restrictor) {
    return 'descriptions-only';
  }
  return null;
}

/**
 * Combinational sub-query plumbing (module-level, deps-param pattern like
 * extractWithSegmentFallback — the single-query graph path stays untouched).
 * One user message can carry several independent sub-requests ("log siva 100
 * and what's my bank balance"); each analytical sub is interpreted, read and
 * answered on its own scope, then joined. Transaction subs run the normal
 * multi-turn flow first; analytical subs wait in pendingSubs and are answered
 * from fresh post-write reads.
 */
interface SubPipelineDeps {
  queryInterpreter: { interpret: (text: string) => Promise<any> };
  toolExecutor: {
    execute: (tool: string, input: any, allowed?: any) => Promise<any>;
  };
  answerGenerator: { generate: (input: any) => Promise<any> };
  allowedToolCodes: string[];
  workflowPrompt: string;
}

interface PlannedSub {
  queryIntent: string;
  filters: any;
  aggregation: { type: 'SUM' | 'COUNT' | 'AVERAGE'; field: string } | null;
  timeRange: { dateFrom: any; dateTo: any };
  balanceRequested: boolean;
  monthExplicit: boolean;
  chartRequested: boolean;
  chartType: string | null;
  detailsRequested: boolean;
  terminologyList: string | null;
  usage: LlmUsage;
}

/**
 * Deterministic core mirrored from interpretQuery (which additionally handles
 * bare-follow-up reuse and broaden-carry — both meaningless for a fresh
 * sub-text, so deliberately not applied here).
 */
async function planAnalyticalSub(
  deps: SubPipelineDeps,
  subText: string,
): Promise<PlannedSub> {
  const result = await deps.queryInterpreter.interpret(subText);
  const aggregationType = result.aggregationType || 'FILTER';
  const aggregation =
    aggregationType === 'SUM' ||
    aggregationType === 'COUNT' ||
    aggregationType === 'AVERAGE'
      ? {
          type: aggregationType,
          field: result.aggregationField || 'amount',
        }
      : null;
  const filters = {
    ...(result.filters || {}),
    limit: result.limit ?? result.filters?.limit ?? null,
  };
  const balanceRequested =
    !!result.wantsBalances || BALANCE_QUESTION_RE.test(subText);
  return {
    queryIntent: aggregationType,
    filters,
    aggregation,
    timeRange: {
      dateFrom: result.filters?.dateFrom,
      dateTo: result.filters?.dateTo,
    },
    balanceRequested,
    chartRequested: !!result.chartRequested,
    chartType: result.chartType || null,
    detailsRequested: !!result.wantsDetails,
    terminologyList: result.terminologyList || null,
    monthExplicit: explicitMonthSheets(result.filters?.sheets).length > 0,
    usage: result.usage,
  };
}

/**
 * Chart rendering factored for reuse (buildChart node + combinational subs).
 * Identical grouping/math — callers wrap the reply/mode/metering.
 */
async function renderChartContent(
  deps: Pick<SubPipelineDeps, 'toolExecutor' | 'allowedToolCodes'>,
  txns: any[],
  requestedType: string | null,
): Promise<{ chartImage: string; text: string }> {
  // Deterministic grouping: debit per color-category (uncategorized rows
  // grouped honestly instead of dropped).
  const sums: Record<string, number> = {};
  for (const t of txns) {
    const cat = t.colourCategory || t.category || 'UNCATEGORIZED';
    sums[cat] = (sums[cat] || 0) + (Number(t.debit) || Number(t.amount) || 0);
  }
  const labels = Object.keys(sums);
  const data = labels.map((l) => Math.round(sums[l] * 100) / 100);
  const total = data.reduce((a, b) => a + b, 0);
  const chartType =
    requestedType === 'bar' || requestedType === 'line' || requestedType === 'pie'
      ? requestedType
      : 'pie';

  const result = await deps.toolExecutor.execute(
    'generate_chart',
    {
      chartType,
      data: { labels, datasets: [{ label: 'Spending', data }] },
      title: 'Spending by category',
    },
    deps.allowedToolCodes,
  );

  const chartImage = Buffer.from(result.imageBuffer).toString('base64');
  logger.log(`Chart rendered: ${result.imageBuffer.length} bytes`);

  return {
    chartImage,
    text: `Chart of your spending across ${labels.length} categor${labels.length === 1 ? 'y' : 'ies'} (total debit ₹${total.toLocaleString('en-IN')}).`,
  };
}

/**
 * Answer one analytical sub-request end to end (interpret → retrieve →
 * answer, plus chart when requested). Metering is returned, not folded —
 * callers own their metadata merge.
 */
async function answerAnalyticalSub(
  deps: SubPipelineDeps,
  subText: string,
): Promise<{
  text: string;
  chartImage: string | null;
  usage: LlmUsage;
  llmCalls: number;
  toolCalls: number;
  count: number;
  filters: any;
}> {
  const plan = await planAnalyticalSub(deps, subText);
  let llmCalls = 1;
  let toolCalls = 0;
  const usage: LlmUsage = {
    promptTokens: plan.usage?.promptTokens || 0,
    completionTokens: plan.usage?.completionTokens || 0,
    totalTokens: plan.usage?.totalTokens || 0,
  };

  // Terminology WORDS (not transactions): deterministic read + format, no
  // LLM answer call. Same split as the main path (routeAfterInterpret).
  if (plan.terminologyList) {
    const lists = await deps.toolExecutor.execute(
      'read_terminology',
      {},
      deps.allowedToolCodes,
    );
    toolCalls++;
    const text = formatTerminologyLists(
      {
        forHome: lists.forHome || [],
        personal: lists.personal || [],
        wishlist: lists.wishlist || [],
      },
      plan.terminologyList,
    );
    return {
      text,
      chartImage: null,
      usage,
      llmCalls,
      toolCalls,
      count: 0,
      filters: plan.filters,
    };
  }

  // Retrieve (mirrors retrieveTransactions core: timeRange fallback dates,
  // forwarded aggregation, authoritative balances on demand). Combo subs
  // obey the same no-period rule as single turns (current-month default).
  const filters = {
    ...(plan.filters || {}),
    dateFrom:
      plan.filters?.dateFrom ?? plan.timeRange?.dateFrom ?? undefined,
    dateTo: plan.filters?.dateTo ?? plan.timeRange?.dateTo ?? undefined,
  };
  const scoped = applyNoPeriodDefault(filters, {
    aggregation: plan.aggregation,
    balanceRequested: !!plan.balanceRequested,
    wantsDetails: !!plan.detailsRequested,
  });

  // Same column-vs-mode backstop as the single path (see interpretQuery).
  if (
    detailScopeFor(subText, !!plan.detailsRequested) ===
      'descriptions-and-amounts' &&
    (filters.modes || []).length === 1 &&
    String(filters.modes[0]).toUpperCase().replace(/\s+/g, '') === 'MONEY'
  ) {
    filters.modes = [];
  }
  const qres = await deps.toolExecutor.execute(
    'query_transactions',
    {
      filters,
      ...(plan.aggregation ? { aggregation: plan.aggregation } : {}),
      ...(plan.balanceRequested ? { includeBalances: true } : {}),
      ...(plan.monthExplicit ? { monthExplicit: true } : {}),
    },
    deps.allowedToolCodes,
  );
  toolCalls++;
  // Same newest-first answer ordering as the single path.
  const txns = orderForAnswer(qres.transactions || []);
  const count =
    qres.aggregation?.count ?? qres.count ?? txns.length ?? 0;

  // Chart first (when requested) — same content as the chart node.
  let chartImage: string | null = null;
  let chartText = '';
  if (plan.chartRequested) {
    if (txns.length === 0) {
      chartText = 'There is no data to chart for that query.';
    } else {
      const ch = await renderChartContent(deps, txns, plan.chartType);
      toolCalls++;
      chartImage = ch.chartImage;
      chartText = ch.text;
    }
  }

  const details = plan.detailsRequested;
  const gen = await deps.answerGenerator.generate({
    transactions: txns,
    queryIntent: plan.queryIntent,
    workflowPrompt: deps.workflowPrompt,
    count,
    note: scoped.queryNote ?? undefined,
    balances: qres.balances || undefined,
    balanceModes:
      plan.filters?.modes && plan.filters.modes.length > 0
        ? plan.filters.modes
        : null,
    details,
    maxRows: details ? EXPENSE_CONFIG.MAX_ROW_ENUMERATION : 20,
    detailScope: detailScopeFor(subText, details),
  });
  llmCalls++;
  usage.promptTokens += gen.usage?.promptTokens || 0;
  usage.completionTokens += gen.usage?.completionTokens || 0;
  usage.totalTokens += gen.usage?.totalTokens || 0;

  // No per-sub regen loop (bounded cost): trust the first draft; the shared
  // validator gates single-query turns. Unclear subs surface as honest
  // zero-hit answers ("none found — broaden?") via the normal prompt rules.
  const text = chartText ? `${chartText}\n\n${gen.text}` : gen.text;
  return { text, chartImage, usage, llmCalls, toolCalls, count, filters: plan.filters };
}

/**
 * Answer a list of sub-requests ({text, intent}) and join them into one
 * combined reply. UNKNOWN parts get a deterministic ask-back note (never
 * answered as a query, never dropped silently). Every part opens by quoting
 * its own sub-question — deterministic, user-worded labels, so a stranger
 * can tell which answer belongs to which ask. Returns the joined text,
 * the last chart image (if any sub charted), and summed metering.
 */
async function answerSubList(
  deps: SubPipelineDeps,
  subs: Array<{ text: string; intent: string }>,
): Promise<{
  text: string;
  chartImage: string | null;
  usage: LlmUsage;
  llmCalls: number;
  toolCalls: number;
  /** Filters of the first zero-hit sub (a later "yes" broadens THIS scope). */
  zeroFilters: any | null;
  /** Filters of the last sub (the turn's working scope when none zeroed). */
  lastFilters: any | null;
}> {
  const parts: string[] = [];
  let chartImage: string | null = null;
  const usage: LlmUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let llmCalls = 0;
  let toolCalls = 0;
  let zeroFilters: any | null = null;
  let lastFilters: any | null = null;
  for (const sub of subs) {
    // Plain-text label (the client renders raw text, no markdown) quoting
    // the asker's own words — generic, never hardcoded.
    const label = `On "${sub.text}":`;
    if (sub.intent === 'UNKNOWN') {
      parts.push(
        `${label}\n\nI couldn't understand this part — please rephrase just that bit.`,
      );
      continue;
    }
    const answered = await answerAnalyticalSub(deps, sub.text);
    parts.push(`${label}\n\n${answered.text}`);
    lastFilters = answered.filters;
    if (zeroFilters === null && answered.count === 0) {
      zeroFilters = answered.filters;
    }
    if (answered.chartImage) chartImage = answered.chartImage;
    llmCalls += answered.llmCalls;
    toolCalls += answered.toolCalls;
    usage.promptTokens += answered.usage.promptTokens;
    usage.completionTokens += answered.usage.completionTokens;
    usage.totalTokens += answered.usage.totalTokens;
  }
  return { text: parts.join('\n\n'), chartImage, usage, llmCalls, toolCalls, zeroFilters, lastFilters };
}

/**
 * Meaning-based combined-total detector: does the query ask for a summed
 * figure across balances ("total sum", "grand total", "altogether",
 * "combined", "all together")? Excludes "total X balance", which names the
 * figure itself rather than asking for a sum. No examples baked in.
 */
function asksCombinedTotal(message: string): boolean {
  const text = String(message || '');
  if (
    /\b(sum|grand total|altogether|combined|all together)\b/i.test(text)
  ) {
    return true;
  }
  if (!/\btotal\b/i.test(text)) {
    return false;
  }
  // "total bank balance" / "balance ... total" = the figure itself, not a sum.
  if (/\btotal\s+\S+\s+balances?\b/i.test(text)) {
    return false;
  }
  if (/\bbalances?\b.*\btotal\b/i.test(text)) {
    return false;
  }
  return true;
}
/**
 * Deterministic terminology-list answer: the user's own words, joined.
 * No LLM — a word list has one correct rendering. Scoped to the asked
 * list; ALL prints all three lines.
 */
function formatTerminologyLists(
  lists: { forHome?: string[]; personal?: string[]; wishlist?: string[] } | null,
  which: string | null,
): string {
  const forHome = lists?.forHome || [];
  const personal = lists?.personal || [];
  const wishlist = lists?.wishlist || [];
  const line = (label: string, items: string[]): string =>
    items.length > 0
      ? `Your ${label}: ${items.join(', ')}.`
      : `Your ${label} is currently empty.`;
  if (which === 'WISHLIST') return line('wishlist', wishlist);
  if (which === 'PERSONAL') return line('personal list', personal);
  if (which === 'FOR_HOME') return line('for-home list', forHome);
  return [
    line('wishlist', wishlist),
    line('personal list', personal),
    line('for-home list', forHome),
  ].join('\n');
}
/**
 * Deterministic balance sentence from sheet values. Last-resort truth when
 * the LLM drops the mandatory balance figures twice — served verbatim.
 */
function deterministicBalanceText(
  balances: Record<string, number | null>,
  modes?: string[] | null,
): string {
  const wanted =
    modes && modes.length > 0
      ? modes.map((m) => normalizeModeLabel(m))
      : Object.keys(balances);
  const parts = wanted.map((mode) => {
    const value = balances[mode];
    return value === null || value === undefined
      ? `${mode}: no recorded balance`
      : `${mode}: ₹${Number(value).toLocaleString('en-IN')}`;
  });
  return `Your balance${wanted.length === 1 ? '' : 's'}: ${parts.join('; ')} (as per your sheet).`;
}
/**
 * Build the clarification question deterministically from what's missing AND
 * what's already known. Same safety as fixed templates (no LLM on the hot
 * path), but the question references the user's own words — "How did you pay
 * for coffee?" instead of a context-free "How did you pay?" every time.
 */
function buildClarificationQuestion(
  missingFields: string[],
  partialTxn?: any,
  transferOpts?: { transferModes?: string[] },
): string {
  const amount =
    partialTxn?.amount > 0 ? `₹${partialTxn.amount}` : null;
  const desc =
    partialTxn?.description && !isGenericDescription(partialTxn.description)
      ? partialTxn.description
      : null;

  if (missingFields.includes('amount')) {
    return desc ? `How much was ${desc}?` : 'How much was the transaction?';
  }
  if (missingFields.includes('description')) {
    return amount
      ? `You mentioned ${amount} — what was it for?`
      : 'What was the transaction for?';
  }
  if (missingFields.includes('mode')) {
    // Direction-aware: a known CREDIT was never "paid" — asking "how did you
    // pay for" a receipt proves the question is a hardcoded script. Receive
    // wording for credits (with amount when known); pay wording otherwise.
    const credit =
      String(partialTxn?.direction || '').toUpperCase() === 'CREDIT';
    // Transfer fork: the line names 2+ methods and no transfer was resolved —
    // offer BOTH readings explicitly instead of forcing a single-mode answer
    // that silently drops the destination. Reply shape is instructed without
    // modeling any order ("from X to Y" in the user's own words).
    const tModes = (transferOpts?.transferModes || []).filter(Boolean);
    if (tModes.length >= 2) {
      const amount = partialTxn?.amount > 0 ? `₹${partialTxn.amount}` : '';
      const desc = partialTxn?.description ? ` (${partialTxn.description})` : '';
      return (
        `You mentioned both ${tModes.join(' and ')} — is ${amount}${desc} moving ` +
        `between your own modes (a self-transfer), or a single payment? ` +
        `If it's a transfer, reply with both modes in FROM → TO order.`
      );
    }
    if (credit) {
      const what = desc ? `(${desc})` : 'it';
      const howMuch = amount ? `${amount} ` : '';
      return `How did you receive ${howMuch}${what}? (PhonePay/Wallet/Money/Bank)`;
    }
    return desc
      ? `How did you pay for ${desc}? (PhonePay/Wallet/Money/Bank)`
      : 'How did you pay? (PhonePay/Wallet/Money/Bank)';
  }
  if (missingFields.includes('direction')) {
    // Avoid stutter when the description already ends with "money"
    // ("amma gave money money going out").
    const descMoney =
      desc && /money$/i.test(desc) ? desc : desc ? `${desc} money` : null;
    return descMoney
      ? `Was ${descMoney} going out (expense) or coming in (income)?`
      : 'Was this money going out (expense) or coming in (income)?';
  }
  return 'Please provide more details about the transaction.';
}

function generateClarificationQuestion(missingFields: string[]): string {
  return buildClarificationQuestion(missingFields);
}

/**
 * Canonicalize a user-typed category ("personal", "pay home", "none") to the
 * workbook enum. Deterministic — never trust the LLM's casing/variants.
 * Unknown words return undefined (caller IGNORES the edit, keeping the old
 * value — a typo must not nuke a good suggestion into null).
 */
function normalizeCategoryLabel(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  const t = String(value).trim().toUpperCase().replace(/[\s_-]+/g, '_');
  if (t === '' || t === 'NULL' || t === 'NONE' || t === 'NO' || t === 'REMOVE' || t === 'UNCATEGORIZED' || t === 'UNCATEGORISED') {
    return null;
  }
  const map: Record<string, string> = {
    AVOID: 'AVOID_EXPENSE',
    AVOID_EXPENSE: 'AVOID_EXPENSE',
    PAY_HOME: 'PAY_HOME_CASH',
    PAY_HOME_CASH: 'PAY_HOME_CASH',
    FAMILY: 'PAY_HOME_CASH',
    HOME_CASH: 'PAY_HOME_CASH',
    PERSONAL: 'PERSONAL_EXPENSE',
    PERSONAL_EXPENSE: 'PERSONAL_EXPENSE',
    HOME: 'HOME_EXPENSE',
    HOME_EXPENSE: 'HOME_EXPENSE',
    FOR_HOME: 'HOME_EXPENSE',
    WISHLIST: 'WISHLIST_EXPENSE',
    WISHLIST_EXPENSE: 'WISHLIST_EXPENSE',
    WISH_LIST: 'WISHLIST_EXPENSE',
  };
  return map[t];
}

/**
 * The category that will actually paint the row: explicit colourCategory,
 * else the LLM suggestion, else the legacy field. Normalized (or null).
 */
function effectiveCategory(txn: any): string | null {
  const raw =
    txn?.colourCategory ?? txn?.suggestedCategory ?? txn?.category ?? null;
  if (raw === null || raw === undefined) return null;
  return normalizeCategoryLabel(raw) ?? null;
}

function formatTransactionBatch(transactions: any[]): string {
  if (transactions.length === 0) {
    return 'No transactions to display.';
  }

  let formatted = `I'll log ${transactions.length} transaction(s):\n\n`;
  transactions.forEach((txn, idx) => {
    // Direction is always shown - the user confirms money-out vs money-in
    // explicitly, never blind. Category is always shown too - it decides
    // the row's color, and a wrong guess (SIVA → yellow PAY_HOME_CASH) must
    // be visible and editable BEFORE it hits the sheet.
    const cat = effectiveCategory(txn) || 'UNCATEGORIZED';
    // Transfer legs travel as a labeled pair so one confirm visibly moves
    // money out of one mode and into the other — never two mystery rows.
    const leg =
      txn.transferLeg && txn.transferFrom && txn.transferTo
        ? ` ↔ Transfer ${txn.transferFrom} → ${txn.transferTo}`
        : '';
    formatted += `${idx + 1}. ${txn.description} - ₹${txn.amount} (${txn.mode}, ${txn.direction || 'DEBIT'}) [${cat}]${leg}\n`;
  });

  return formatted;
}

function applyEdits(batch: any[], edits: any[]): any[] {
  const updated = [...batch];

  for (const edit of edits) {
    const idx = edit.itemNumber - 1; // Convert to 0-indexed
    if (idx >= 0 && idx < updated.length) {
      // Category edits are canonicalized deterministically ("personal" →
      // PERSONAL_EXPENSE) and fanned out to every category-carrying field so
      // display, color mapping and the tool contract all agree. Unknown words
      // leave the row untouched (a typo must not erase a good suggestion).
      // "remove"/"none" clears to null (row lands uncolored) deliberately.
      if (
        edit.field === 'category' ||
        edit.field === 'suggestedCategory' ||
        edit.field === 'colourCategory'
      ) {
        const canonical = normalizeCategoryLabel(edit.newValue);
        if (canonical !== undefined) {
          updated[idx] = {
            ...updated[idx],
            category: canonical,
            suggestedCategory: canonical,
            colourCategory: canonical,
          };
        } else {
          logger.warn(
            `Ignoring unrecognized category edit "${edit.newValue}" on item ${edit.itemNumber}`,
          );
        }
        continue;
      }
      updated[idx] = {
        ...updated[idx],
        [edit.field]: edit.newValue,
      };
    }
  }

  return updated;
}
