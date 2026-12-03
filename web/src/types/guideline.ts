export type AgencyRegion = '중앙' | '수도권' | '충청' | '호남' | '영남' | '강원·제주';

export interface Agency {
  id: string;
  name: string;
  shortName: string;
  region: AgencyRegion;
  portalUrl: string;
  resourceBoardUrl?: string;
}

export type GuidelineCategory =
  | '학교회계·예산'
  | '학원·교습소'
  | '학사·교육과정'
  | '인사·복무'
  | '시설·안전'
  | '감사·청렴'
  | '정보공개·민원';

export type LifecycleStatus = 'active' | 'upcoming' | 'deprecated';

export type FileFormat = 'hwpx' | 'hwp' | 'pdf';

export type SourceChannel = 'agency_portal' | 'open_go_kr_full' | 'open_go_kr_partial';

export interface DocumentTable {
  caption: string;
  headers: string[];
  rows: string[][];
}

export interface DocumentSection {
  id: string;
  clauseNumber: string;
  title: string;
  page: number;
  content: string;
  table?: DocumentTable;
}

export interface GuidelineDocument {
  id: string;
  title: string;
  agencyId: string;
  category: GuidelineCategory;
  year: number;
  effectiveDate: string;
  status: LifecycleStatus;
  supersededById?: string;
  deprecatedReason?: string;
  fileFormat: FileFormat;
  fileName: string;
  fileSizeKB: number;
  pageCount: number;
  textExtracted: boolean;
  pdfConverted: boolean;
  extractionEngine: string;
  gcsPath: string;
  pdfGcsPath?: string | null;
  sha256Short: string;
  collectedAt: string;
  sourceChannel: SourceChannel;
  sourceUrl: string;
  sourceBoardName: string;
  summary: string;
  tags: string[];
  comparisonGroup?: string;
  comparisonMetrics?: Record<string, string>;
  sections: DocumentSection[];
}

export interface RagCitation {
  index: number;
  docId: string;
  docTitle: string;
  agencyShortName: string;
  year: number;
  sectionId: string;
  clauseNumber: string;
  page: number;
  excerpt: string;
}

export type LawLevel = 'statute' | 'decree' | 'rule' | 'admin_rule' | 'ordinance';

export interface LawClauseRef {
  lawName: string;
  lawLevel: LawLevel;
  articleNumber: string;
  articleTitle: string;
  effectiveDate: string;
  content: string;
  lawGoKrUrl: string;
  apiTarget: 'law' | 'admrul' | 'ordin';
  mstId: string;
}

export interface ThreeTierRow {
  id: string;
  topic: string;
  statute: LawClauseRef;
  decree: LawClauseRef | null;
  rule: LawClauseRef | null;
  delegatedAdminRule?: LawClauseRef | null;
  relatedOrdinances?: Array<LawClauseRef & { agencyId: string }>;
  relatedGuidelineIds: string[];
}

export interface LawBundle {
  id: string;
  title: string;
  category: GuidelineCategory;
  mstId: string;
  lawId: string;
  statuteName: string;
  decreeName: string;
  ruleName: string;
  effectiveDate: string;
  promulgationInfo: string;
  summary: string;
  lawGoKrUrl: string;
  thdCmpApiUrlPreview: string;
  tags: string[];
  rows: ThreeTierRow[];
}

export interface LegalBasisCitation {
  bundleId: string;
  rowId: string;
  lawName: string;
  articleNumber: string;
  articleTitle: string;
  levelLabel: string;
  summary: string;
  lawGoKrUrl: string;
}

export interface RagAnswer {
  query: string;
  summary: string;
  keyPoints: string[];
  citations: RagCitation[];
  legalBasis?: LegalBasisCitation[];
  excludedDeprecatedCount: number;
  engineLabel: string;
}

export type SortOption = 'latest' | 'relevance' | 'agency';

export interface SearchFilters {
  query: string;
  agencyIds: string[];
  categories: GuidelineCategory[];
  years: number[];
  formats: FileFormat[];
  sourceChannels: SourceChannel[];
  activeOnly: boolean;
  sortBy: SortOption;
}

export interface ComparisonPreset {
  id: string;
  title: string;
  description: string;
  comparisonGroup: string;
  docIds: string[];
}

export interface CrawlBatchSummary {
  batchId: string;
  scheduledCron: string;
  lastRunAt: string;
  nextRunAt: string;
  agenciesCovered: number;
  totalAgencies: number;
  publicOnlyVerified: boolean;
  gcsBucket: string;
  firestoreCollection: string;
}

export interface SignedUrlResponse {
  docId: string;
  signedUrl: string;
  expiresAt: string;
  fileName: string;
  contentType: string;
  downloadMode?: 'gcs_signed' | 'local_api' | 'mock';
}

export interface BackendHealthResponse {
  status: string;
  runtime?: string;
  modes: {
    gcs: 'live' | 'local_fallback';
    r2?: 'live' | 'unconfigured';
    firestore: 'live' | 'local_json';
    d1?: 'live' | 'local';
    geminiFileSearch: 'live' | 'local_fallback';
    lawApi: 'live' | 'seed_fallback';
    telegram: 'live' | 'dry_run';
    githubDispatch?: 'live' | 'unconfigured';
  };
}

export interface LawSearchResultItem {
  lawName: string;
  lawId: string;
  mstId: string;
  target: 'law' | 'admrul' | 'ordin';
  promulgationDate: string;
  effectiveDate: string;
  ministryOrAgency: string;
  lawGoKrUrl: string;
  matchedBundleId?: string | null;
}

export interface LawSearchResponse {
  query: string;
  target: string;
  sourceMode: 'live' | 'seed';
  items: LawSearchResultItem[];
  bundles: LawBundle[];
}

export interface EducationOrdinance {
  id: string;
  agencyId: string;
  agencyName: string;
  title: string;
  ordinanceKind: string;
  promulgationDate: string;
  revisionType: string;
  mstId: string;
  lawGoKrUrl: string;
  elisUrl: string;
  collectedAt: string;
}

export interface OrdinanceListResponse {
  totalCount: number;
  items: EducationOrdinance[];
  agencyCounts: Record<string, number>;
  sourceMode: 'd1' | 'live' | 'seed';
}

export interface CrawlRunRequest {
  dryRun?: boolean;
  agencyIds?: string[];
  maxDocsPerAgency?: number;
  maxPages?: number;
  query?: string;
  includeOpenGoKr?: boolean;
}

export interface CrawlIngestedDocSummary {
  id: string;
  agencyId: string;
  title: string;
  fileFormat: FileFormat;
  year: number;
}

export interface CrawlRunResponse {
  batchId: string;
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  agenciesProcessed: number;
  documentsDiscovered: number;
  documentsIngested: number;
  documentsSkippedDuplicate: number;
  blockedUrls: string[];
  errors: string[];
  ingestedDocs?: CrawlIngestedDocSummary[];
  cooldownSkippedAgencies?: string[];
  cooldownSeconds?: number;
}

export interface TelegramBotReply {
  id: string;
  query: string;
  answerText: string;
  references: Array<{
    docId: string;
    docTitle: string;
    agencyShortName: string;
    year: number;
    sectionId: string;
    clauseNumber: string;
    page: number;
    sourceUrl: string;
    snippet: string;
  }>;
  legalBasis?: LegalBasisCitation[];
  excludedDeprecatedCount: number;
  timestamp: string;
}

export interface BulkCrawlDispatchRequest {
  agencies?: string;
  maxPages?: number;
  maxDocsPerAgency?: number;
}

export interface WorkflowRunSummary {
  id: number;
  runNumber: number;
  status: string;
  conclusion: string | null;
  event: string;
  createdAt: string;
  updatedAt: string;
  htmlUrl: string;
}

export interface BulkCrawlDispatchResponse {
  ok: boolean;
  dispatched: boolean;
  repo: string;
  workflowFile: string;
  ref: string;
  inputs: {
    agencies: string;
    max_pages: string;
    max_docs_per_agency: string;
  };
  actionsUrl: string;
  message: string;
  latestRun?: WorkflowRunSummary | null;
}

export interface BulkCrawlStatusResponse {
  ok: boolean;
  repo: string;
  workflowFile: string;
  actionsUrl: string;
  runs: WorkflowRunSummary[];
}

export type BoardHealthStatus =
  | 'healthy'
  | 'warning_zero'
  | 'error'
  | 'worker_restricted'
  | 'never_checked';

export interface BoardHealthReportItem {
  boardUrl: string;
  agencyId: string;
  boardName: string;
  itemCount: number;
  errorMessage?: string | null;
  topPostUrl?: string | null;
  checkedAt?: string;
}

export interface BoardHealthEntry {
  boardUrl: string;
  agencyId: string;
  boardName: string;
  lastCheckedAt: string | null;
  lastOkAt: string | null;
  lastItemCount: number;
  lastError: string | null;
  consecutiveFailures: number;
  consecutiveZeroItems: number;
  lastTopPostUrl: string | null;
  status: BoardHealthStatus;
}

export interface BoardHealthSummaryResponse {
  ok: boolean;
  totalBoards: number;
  healthyBoards: number;
  warningZeroBoards: number;
  errorBoards: number;
  workerRestrictedBoards: number;
  neverCheckedBoards: number;
  items: BoardHealthEntry[];
}

export interface BoardWatchRunResponse {
  ok: boolean;
  checkedBoards: number;
  changedAgencies: string[];
  edgeRestrictedAgencies?: string[];
  dispatched: boolean;
  dispatchReason: string;
  errorBoards: number;
  warningZeroBoards: number;
  workerRestrictedBoards: number;
  actionsUrl?: string;
}

export type AppTab = 'search' | 'law' | 'files' | 'compare';
