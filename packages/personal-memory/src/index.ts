/**
 * `@gotong/personal-memory` — the memory engine for the resident butler.
 *
 * Public surface:
 *   - `renderFrozenBlock`        pure, byte-stable memory → markdown renderer
 *   - `MemorySession`            once-per-session frozen-block memoizer
 *   - `MemoryToolset`            remember / recall / forget as LLM tools
 *   - `MemoryRetriever`          swappable `recall` backend (vector / chroma-mcp)
 *   - `MemoryAugmentedAgent`     LlmAgent + frozen-block injection + tools + capture
 *   - `buildTurnCapture` (+ helpers)  turn-end → episodic capture (M2)
 *   - `MemoryReviewParticipant`  heartbeat-driven review loop (M2)
 *   - `consolidate` (+ `consolidateReviewer`)  episodic→semantic profile distillation (M3)
 *   - `PersonalMemoryError`      typed error
 *
 * See `docs/zh/PERSONAL-BUTLER-DESIGN.md` (milestones M1–M3).
 */

export * from './verified-skills.js'
export { scanMemory } from './scan.js'
export { MemoryReadBudget, MEMORY_READ_BYTES, MEMORY_READ_PAGE_BYTES, utf8Prefix } from './read-budget.js'
export { renderEvidence, evidenceSources, packEvidence } from './evidence.js'
export { formatTurnTime, temporalOf } from './temporal.js'
export { filterRecall, type RecallQuery } from './recall-query.js'
export {
  prepareEvidenceCorrection,
  type EvidenceCorrectionOptions,
  type EvidenceCorrectionPlan,
} from './correction.js'
export {
  renderFrozenBlock,
  renderClusteredFrozenBlock,
  DEFAULT_PROCEDURE_SECTION_MAX,
  type RenderFrozenBlockOptions,
  type RenderClusteredFrozenBlockOptions,
} from './frozen-block.js'
export { MemorySession, type MemorySessionOptions } from './session.js'
export {
  MemoryToolset,
  type MemoryToolsetOptions,
  type MemoryReinforcer,
  type MemoryLinkLookup,
} from './toolset.js'
export {
  handleRetriever,
  lexicalRetriever,
  type MemoryRetriever,
  type RetrieverOptions,
} from './retriever.js'
export {
  embeddingRetriever,
  cosineSimilarity,
  type Embedder,
  type EmbeddingRetrieverOptions,
} from './embedding-retriever.js'
export { localBigramEmbedder } from './local-embedder.js'
export {
  fusedRetriever,
  fuseArms,
  type FusionRetrieverOptions,
  type FusableItem,
  type FuseArmsOptions,
} from './fusion-retriever.js'
export {
  InvertedIndex,
  buildInvertedIndex,
  invertedIndexRetriever,
  type InvertedIndexSnapshot,
} from './inverted-index.js'
export {
  scoreRetriever,
  formatBenchResult,
  scoreRankedIds,
  aggregateRankedScores,
  formatRankedResult,
  type RankedScore,
  type RankedCaseScore,
  type RankedAggregate,
  type RecallCase,
  type RecallCategory,
  type RetrieverFactory,
  type CaseScore,
  type BenchResult,
} from './benchmark.js'

// 联想网 (memory economy M2) — the derived associative layer over every store.
// Pure: pointers in, ranked pointers out. Nothing here writes or deletes.
export {
  deriveEdges,
  diffuse,
  applyStoreQuota,
  renderMemorySheet,
  DEFAULT_EDGE_TOP_K,
  DEFAULT_NODE_SALIENCE,
  EDGE_KIND_WEIGHT,
  DEFAULT_TEMPORAL_WINDOW_MS,
  DEFAULT_COOCCUR_MIN,
  DEFAULT_HOPS,
  DEFAULT_HOP_DECAY,
  DEFAULT_MAX_ACTIVATED,
  DEFAULT_SHEET_BYTES,
  DEFAULT_SHEET_LINES,
  type AssocStore,
  type AssocNode,
  type AssocEdge,
  type AssocEdgeKind,
  type AssocActivation,
  type DeriveEdgesOptions,
  type DiffuseOptions,
  type MemorySheetOptions,
} from './assoc-net.js'
export {
  scoreCloseDecisions,
  scoreSelfContainment,
  gradeSelfContainment,
  hasDanglingPronounLead,
  formatWriteBenchResult,
  WRITE_BENCH_NOW,
  FORGET_PROJECTION_SYNC_LINE,
  type CloseCategory,
  type CloseSeed,
  type CloseExpectation,
  type CloseCase,
  type CloseCheck,
  type CloseCaseScore,
  type CloseBenchResult,
  type CloseBenchOptions,
  type WriteBenchMemory,
  type WriteBenchMemoryFactory,
  type WriteBenchDeciderFactory,
  type ContainmentSpec,
  type ContainmentVerdict,
  type ContainmentFactCase,
  type ContainmentBenchResult,
} from './write-benchmark.js'
export {
  MemoryAugmentedAgent,
  type MemoryAugmentedAgentOptions,
} from './agent.js'
// 记忆经济 M4:写侧新颖门 —— 复述在写下的那一刻就折进既有条。它只判「像不像」,
// 永远不判「对不对」;而且一个字节都不删 —— 折叠 = 不写,不是写了再删。
export {
  DEFAULT_NOVELTY_WINDOW,
  META_RESTATED,
  judgeNovelty,
  mutualCoverage,
  rememberNovel,
  restatedCountOf,
  type JudgeNoveltyOptions,
  type NoveltyGateOptions,
  type NoveltyOutcome,
  type NoveltyVerdict,
} from './novelty.js'

// M4 的尺子(写侧折叠)。住 src 而不是 tests —— CI 门与将来的真档 runner 跑同一份。
export {
  NOVELTY_BENCH_NOW,
  formatNoveltyResult,
  scoreNovelty,
  type NoveltyBenchResult,
  type NoveltyCase,
  type NoveltyCaseScore,
  type NoveltyMemoryFactory,
  type NoveltyTurn,
  type NoveltyWriter,
} from './novelty-benchmark.js'

export {
  buildTurnCapture,
  extractUserText,
  extractReplyText,
  isHeartbeatPayload,
  DEFAULT_CAPTURE_MAX_CHARS,
  type TurnCaptureInput,
} from './capture.js'
export {
  MemoryReviewParticipant,
  composeReviewers,
  HEARTBEAT_OK,
  MEMORY_REVIEW_ID,
  DEFAULT_REVIEW_MIN_EPISODIC,
  DEFAULT_REVIEW_RECALL_K,
  type MemoryReviewParticipantOptions,
  type MemoryReviewer,
  type ReviewPolicy,
  type ReviewContext,
  type ReviewOutcome,
} from './review.js'
export {
  consolidate,
  shouldConsolidate,
  consolidateReviewer,
  distillWithinCap,
  DEFAULT_CONSOLIDATE_SYSTEM,
  DEFAULT_CONSOLIDATE_TRIGGER_ENTRIES,
  DEFAULT_CONSOLIDATE_TRIGGER_BYTES,
  DEFAULT_CONSOLIDATE_KEEP_RECENT,
  DEFAULT_PROFILE_HARD_CAP,
  isProfile,
  META_PROFILE,
  type MemorySummarizer,
  type ConsolidateOptions,
  type ConsolidateResult,
} from './consolidate.js'
export {
  DEFAULT_TIERS,
  META_TIER,
  META_LEVEL,
  tierOf,
  levelOf,
  isDigest,
  isClusterProfile,
  isKnownTier,
  normalizeTier,
  routeFallback,
  type TierSpec,
  type TierConfig,
  type MemoryLevel,
} from './tiers.js'
export {
  consolidateTiered,
  promoteCluster,
  tieredReviewer,
  DEFAULT_DIGEST_HARD_CAP,
  DEFAULT_PROMOTE_AFTER_DIGESTS,
  DEFAULT_PROMOTE_MIN_IMPORTANCE,
  type ConsolidateTieredOptions,
  type ConsolidateTieredResult,
  type TieredDigest,
  type PromoteClusterOptions,
  type PromoteClusterResult,
  type TieredReviewerOptions,
} from './consolidate-tiered.js'
export {
  clampImportance,
  importanceOf,
  compareByImportanceThenRecency,
  DEFAULT_IMPORTANCE,
  MIN_IMPORTANCE,
  MAX_IMPORTANCE,
  PIN_IMPORTANCE,
  META_IMPORTANCE,
  type Importance,
} from './importance.js'
export {
  enforceBudget,
  budgetReviewer,
  entryBytes,
  levelRank,
  BUDGET_SCAN_LIMIT,
  DEFAULT_PROTECT_RECENT_EPISODIC,
  type EnforceBudgetOptions,
  type EnforceBudgetResult,
  type MemoryUsageMeasure,
} from './budget.js'
export {
  reconcile,
  reconcileReviewer,
  DEFAULT_RECONCILE_SYSTEM,
  DEFAULT_RECONCILE_TRIGGER_ENTRIES,
  RECONCILE_RECALL_WINDOW,
  type ReconcileOp,
  type ReconcileOptions,
  type ReconcileResult,
} from './reconcile.js'
export {
  extractDurableFacts,
  saveBeforeCompact,
  DEFAULT_COMPACTION_SYSTEM,
  DEFAULT_COMPACTION_MAX_CHARS,
  DEFAULT_COMPACTION_MIN_MESSAGES,
  META_COMPACTED,
  type DurableFact,
  type CompactionMessage,
  type ExtractDurableFactsOptions,
  type SaveBeforeCompactOptions,
  type SaveBeforeCompactResult,
} from './compaction.js'
export {
  cleanOutputs,
  cleanOutputsReviewer,
  DEFAULT_CLEAN_KINDS,
  DEFAULT_CLEAN_STALE_MS,
  CLEAN_SCAN_LIMIT,
  type CleanOutputsOptions,
  type CleanOutputsReviewerOptions,
  type CleanOutputsResult,
} from './clean-outputs.js'
export { relevanceScore, extractTerms, extractRecallTerms } from './relevance.js'
export {
  atomicFactsReviewer,
  parseFacts,
  isAtomicFact,
  META_ATOMIC_FACT,
  DEFAULT_ATOMIC_FACTS_SYSTEM,
  DEFAULT_ATOMIC_FACTS_TRIGGER_ENTRIES,
  DEFAULT_FACT_DEDUP_THRESHOLD,
  DEFAULT_MAX_FACTS_PER_PASS,
  ATOMIC_FACTS_RECALL_WINDOW,
  type AtomicFactsReviewerOptions,
} from './atomic-facts.js'
export {
  linkRelated,
  linksOf,
  mergeLinks,
  buildLinkGraph,
  diffLinkUpdates,
  expandByLinks,
  defaultLinkScorer,
  META_LINKS,
  DEFAULT_LINK_TOP_K,
  DEFAULT_LINK_EXPAND,
  type LinkScorer,
  type LinkRelatedOptions,
  type LinkUpdate,
  type BuildLinkGraphOptions,
  type ExpandByLinksOptions,
} from './links.js'
export {
  linkPass,
  linkReviewer,
  LINK_RECALL_WINDOW,
  DEFAULT_LINK_TRIGGER_ENTRIES,
  type MemoryLinkWriter,
  type LinkPassOptions,
  type LinkPassResult,
} from './link-pass.js'
export {
  formOf,
  isProcedure,
  cleanSteps,
  stepsOf,
  formatProcedureSteps,
  FORM_PROCEDURE,
  META_FORM,
  META_STEPS,
} from './procedure.js'
export {
  isActive,
  isClosed,
  isExpired,
  validFromOf,
  validToOf,
  supersedesOf,
  openedMeta,
  closedMeta,
  META_VALID_FROM,
  META_VALID_TO,
  META_SUPERSEDES,
  type MemoryValidityWriter,
} from './bitemporal.js'
export {
  effectiveSalience,
  reinforcedMeta,
  recallCountOf,
  lastRecalledOf,
  META_RECALL_COUNT,
  META_LAST_RECALLED,
  DEFAULT_SALIENCE_HALF_LIFE_MS,
  DEFAULT_REINFORCE_WEIGHT,
  type SalienceOptions,
} from './salience.js'
export {
  dreamingReviewer,
  dreamScore,
  queryFingerprint,
  queryHitMeta,
  queryHitsOf,
  queryDiversityOf,
  META_QUERY_HITS,
  DEFAULT_QUERY_HITS_CAP,
  DEFAULT_FINGERPRINT_TERMS,
  DEFAULT_DREAM_PROMOTE_GATE,
  DEFAULT_DREAM_PRUNE_GATE,
  DEFAULT_DREAM_STALE_MS,
  DEFAULT_DREAM_MAX_CANDIDATES,
  type MemoryQueryHitWriter,
  type DreamScoreOptions,
  type DreamedEntry,
  type DreamRecord,
  type DreamDiaryWriter,
  type DreamingReviewerOptions,
} from './dreaming.js'
export {
  clusterBySimilarity,
  detectProcedureCandidates,
  procedureAuthoringReviewer,
  umbrellaReviewer,
  activeProcedures,
  isProcedurized,
  isUmbrella,
  DEFAULT_AUTHOR_SYSTEM,
  DEFAULT_MERGE_SYSTEM,
  DEFAULT_AUTHOR_MIN_OCCURRENCES,
  DEFAULT_CLUSTER_SIMILARITY,
  DEFAULT_UMBRELLA_MIN_CLUSTER,
  DEFAULT_SKILLS_MAX_CANDIDATES,
  DEFAULT_SKILLS_SCAN,
  META_PROCEDURIZED,
  META_UMBRELLA,
  type DraftedProcedure,
  type ProcedureDrafter,
  type ClusterOptions,
  type ProcedureCandidate,
  type DetectProcedureOptions,
  type ProcedureAuthoringReviewerOptions,
  type UmbrellaReviewerOptions,
} from './skills.js'
export { PersonalMemoryError, type PersonalMemoryErrorCode } from './errors.js'

// 记忆经济 M3c:阶梯第 ③ 级降温。只盖 `validTo` 与剪死链,没有一行 `forget`。
export {
  selectForCooling,
  pruneDeadLinks,
  coolingReviewer,
  AD_HOC_LEVEL_RANK,
  COOLING_RUNG,
  DEFAULT_PROTECT_RECENT,
  DEFAULT_MAX_COOL_PER_TICK,
  type CoolingSelection,
  type CoolingSkipped,
  type SelectForCoolingOptions,
  type CoolingReviewerOptions,
} from './cooling.js'

// 记忆经济 M3a:记忆账纯核。只算账不动东西 —— 零 I/O、零模型、零删除。
export {
  readLedger,
  rungFor,
  formatLedger,
  RUNG_OPEN_AT,
  RUNG_HYSTERESIS,
  RUNG_LABELS,
  type LedgerLine,
  type LedgerStoreReading,
  type LedgerReading,
  type LedgerRung,
} from './memory-ledger.js'
