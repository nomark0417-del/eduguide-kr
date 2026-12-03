from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field


class CamelModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True)


LifecycleStatus = Literal["active", "upcoming", "deprecated"]
FileFormat = Literal["hwpx", "hwp", "pdf"]
SourceChannel = Literal["agency_portal", "open_go_kr_full", "open_go_kr_partial"]
LawLevel = Literal["statute", "decree", "rule", "admin_rule", "ordinance"]


class DocumentTable(CamelModel):
    caption: str
    headers: List[str]
    rows: List[List[str]]


class DocumentSection(CamelModel):
    id: str
    clause_number: str = Field(alias="clauseNumber")
    title: str
    page: int
    content: str
    table: Optional[DocumentTable] = None


class GuidelineDocument(CamelModel):
    id: str
    title: str
    agency_id: str = Field(alias="agencyId")
    category: str
    year: int
    effective_date: str = Field(alias="effectiveDate")
    status: LifecycleStatus
    superseded_by_id: Optional[str] = Field(default=None, alias="supersededById")
    deprecated_reason: Optional[str] = Field(default=None, alias="deprecatedReason")
    file_format: FileFormat = Field(alias="fileFormat")
    file_name: str = Field(alias="fileName")
    file_size_kb: int = Field(alias="fileSizeKB")
    page_count: int = Field(alias="pageCount")
    text_extracted: bool = Field(alias="textExtracted")
    pdf_converted: bool = Field(alias="pdfConverted")
    extraction_engine: str = Field(alias="extractionEngine")
    gcs_path: str = Field(alias="gcsPath")
    pdf_gcs_path: Optional[str] = Field(default=None, alias="pdfGcsPath")
    sha256_short: str = Field(alias="sha256Short")
    collected_at: str = Field(alias="collectedAt")
    source_channel: SourceChannel = Field(alias="sourceChannel")
    source_url: str = Field(alias="sourceUrl")
    source_board_name: str = Field(alias="sourceBoardName")
    summary: str
    tags: List[str] = Field(default_factory=list)
    comparison_group: Optional[str] = Field(default=None, alias="comparisonGroup")
    comparison_metrics: Optional[Dict[str, str]] = Field(
        default=None, alias="comparisonMetrics"
    )
    sections: List[DocumentSection] = Field(default_factory=list)


class RagCitation(CamelModel):
    index: int
    doc_id: str = Field(alias="docId")
    doc_title: str = Field(alias="docTitle")
    agency_short_name: str = Field(alias="agencyShortName")
    year: int
    section_id: str = Field(alias="sectionId")
    clause_number: str = Field(alias="clauseNumber")
    page: int
    excerpt: str


class LegalBasisCitation(CamelModel):
    bundle_id: str = Field(alias="bundleId")
    row_id: str = Field(alias="rowId")
    law_name: str = Field(alias="lawName")
    article_number: str = Field(alias="articleNumber")
    article_title: str = Field(alias="articleTitle")
    level_label: str = Field(alias="levelLabel")
    summary: str
    law_go_kr_url: str = Field(alias="lawGoKrUrl")


class RagAnswer(CamelModel):
    query: str
    summary: str
    key_points: List[str] = Field(alias="keyPoints")
    citations: List[RagCitation]
    legal_basis: List[LegalBasisCitation] = Field(
        default_factory=list, alias="legalBasis"
    )
    excluded_deprecated_count: int = Field(alias="excludedDeprecatedCount")
    engine_label: str = Field(alias="engineLabel")


class SignedUrlResponse(CamelModel):
    doc_id: str = Field(alias="docId")
    signed_url: str = Field(alias="signedUrl")
    expires_at: str = Field(alias="expiresAt")
    file_name: str = Field(alias="fileName")
    content_type: str = Field(alias="contentType")
    download_mode: Literal["gcs_signed", "local_api", "mock"] = Field(
        default="local_api", alias="downloadMode"
    )


class CrawlBatchSummary(CamelModel):
    batch_id: str = Field(alias="batchId")
    scheduled_cron: str = Field(alias="scheduledCron")
    last_run_at: str = Field(alias="lastRunAt")
    next_run_at: str = Field(alias="nextRunAt")
    agencies_covered: int = Field(alias="agenciesCovered")
    total_agencies: int = Field(alias="totalAgencies")
    public_only_verified: bool = Field(alias="publicOnlyVerified")
    gcs_bucket: str = Field(alias="gcsBucket")
    firestore_collection: str = Field(alias="firestoreCollection")


class LawClauseRef(CamelModel):
    law_name: str = Field(alias="lawName")
    law_level: LawLevel = Field(alias="lawLevel")
    article_number: str = Field(alias="articleNumber")
    article_title: str = Field(alias="articleTitle")
    effective_date: str = Field(alias="effectiveDate")
    content: str
    law_go_kr_url: str = Field(alias="lawGoKrUrl")
    api_target: Literal["law", "admrul", "ordin"] = Field(alias="apiTarget")
    mst_id: str = Field(alias="mstId")


class OrdinanceClauseRef(LawClauseRef):
    agency_id: str = Field(alias="agencyId")


class ThreeTierRow(CamelModel):
    id: str
    topic: str
    statute: LawClauseRef
    decree: Optional[LawClauseRef] = None
    rule: Optional[LawClauseRef] = None
    delegated_admin_rule: Optional[LawClauseRef] = Field(
        default=None, alias="delegatedAdminRule"
    )
    related_ordinances: List[OrdinanceClauseRef] = Field(
        default_factory=list, alias="relatedOrdinances"
    )
    related_guideline_ids: List[str] = Field(
        default_factory=list, alias="relatedGuidelineIds"
    )


class LawBundle(CamelModel):
    id: str
    title: str
    category: str
    mst_id: str = Field(alias="mstId")
    law_id: str = Field(alias="lawId")
    statute_name: str = Field(alias="statuteName")
    decree_name: str = Field(alias="decreeName")
    rule_name: str = Field(alias="ruleName")
    effective_date: str = Field(alias="effectiveDate")
    promulgation_info: str = Field(alias="promulgationInfo")
    summary: str
    law_go_kr_url: str = Field(alias="lawGoKrUrl")
    thd_cmp_api_url_preview: str = Field(alias="thdCmpApiUrlPreview")
    tags: List[str] = Field(default_factory=list)
    rows: List[ThreeTierRow] = Field(default_factory=list)


class LawSearchResultItem(CamelModel):
    law_name: str = Field(alias="lawName")
    law_id: str = Field(alias="lawId")
    mst_id: str = Field(alias="mstId")
    target: Literal["law", "admrul", "ordin"]
    promulgation_date: str = Field(default="", alias="promulgationDate")
    effective_date: str = Field(default="", alias="effectiveDate")
    ministry_or_agency: str = Field(default="", alias="ministryOrAgency")
    law_go_kr_url: str = Field(alias="lawGoKrUrl")
    matched_bundle_id: Optional[str] = Field(default=None, alias="matchedBundleId")


class LawSearchResponse(CamelModel):
    query: str
    target: str
    source_mode: Literal["live", "seed"] = Field(alias="sourceMode")
    items: List[LawSearchResultItem]
    bundles: List[LawBundle]


class EducationOrdinance(CamelModel):
    id: str
    agency_id: str = Field(alias="agencyId")
    agency_name: str = Field(alias="agencyName")
    title: str
    ordinance_kind: str = Field(alias="ordinanceKind")
    promulgation_date: str = Field(alias="promulgationDate")
    revision_type: str = Field(alias="revisionType")
    mst_id: str = Field(alias="mstId")
    law_go_kr_url: str = Field(alias="lawGoKrUrl")
    elis_url: str = Field(alias="elisUrl")
    collected_at: str = Field(alias="collectedAt")


class TelegramReference(CamelModel):
    doc_id: str = Field(alias="docId")
    doc_title: str = Field(alias="docTitle")
    agency_short_name: str = Field(alias="agencyShortName")
    year: int
    section_id: str = Field(alias="sectionId")
    clause_number: str = Field(alias="clauseNumber")
    page: int
    source_url: str = Field(alias="sourceUrl")
    snippet: str


class TelegramBotReply(CamelModel):
    id: str
    query: str
    answer_text: str = Field(alias="answerText")
    references: List[TelegramReference] = Field(default_factory=list)
    legal_basis: List[LegalBasisCitation] = Field(
        default_factory=list, alias="legalBasis"
    )
    excluded_deprecated_count: int = Field(alias="excludedDeprecatedCount")
    timestamp: str
    inline_keyboard: List[List[Dict[str, Any]]] = Field(
        default_factory=list, alias="inlineKeyboard"
    )


class RagAskRequest(CamelModel):
    query: str
    include_deprecated: bool = Field(default=False, alias="includeDeprecated")


class CrawlRunRequest(CamelModel):
    dry_run: bool = Field(default=True, alias="dryRun")
    agency_ids: Optional[List[str]] = Field(default=None, alias="agencyIds")
    max_docs_per_agency: int = Field(default=3, ge=1, le=20, alias="maxDocsPerAgency")
    include_open_go_kr: bool = Field(default=True, alias="includeOpenGoKr")


class CrawlRunResponse(CamelModel):
    batch_id: str = Field(alias="batchId")
    dry_run: bool = Field(alias="dryRun")
    started_at: str = Field(alias="startedAt")
    finished_at: str = Field(alias="finishedAt")
    agencies_processed: int = Field(alias="agenciesProcessed")
    documents_discovered: int = Field(alias="documentsDiscovered")
    documents_ingested: int = Field(alias="documentsIngested")
    documents_skipped_duplicate: int = Field(alias="documentsSkippedDuplicate")
    blocked_urls: List[str] = Field(default_factory=list, alias="blockedUrls")
    errors: List[str] = Field(default_factory=list)
