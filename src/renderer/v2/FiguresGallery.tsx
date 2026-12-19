import { Columns2, ExternalLink, FileSpreadsheet, FileText, Microscope, Search, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { V2FigureItem } from "../../v2/api-types.ts";
import {
  formatClaimProsePlain,
  resolveTextWithLiveValues,
  stripClaimProsePrefix,
} from "../../v2/draft-renderer.ts";
import type { Check, CheckFreshness, EvaluatedClaim } from "../../v2/types.ts";

export interface FiguresGalleryProps {
  figures: V2FigureItem[];
  claims: EvaluatedClaim[];
  checks?: Readonly<Record<string, Check>>;
  checkFreshness?: Readonly<Record<string, CheckFreshness>>;
  onInspectCheck: (checkId: string, claimId?: string) => void;
  onOpenSourcePage: (sourceFile: string, page: number) => void;
}

type KindFilter = "all" | "data" | "passage";

function truncateLabel(text: string, maxLen = 52): string {
  const clean = stripClaimProsePrefix(text).replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

export function FiguresGallery({
  figures,
  claims,
  checks,
  checkFreshness,
  onInspectCheck,
  onOpenSourcePage,
}: FiguresGalleryProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [claimFilter, setClaimFilter] = useState<string>("all");
  const [compareIds, setCompareIds] = useState<string[]>([]);

  const resolveFigureText = (text: string): string =>
    resolveTextWithLiveValues(text, checks ?? {}, {
      ...(checkFreshness !== undefined ? { checkFreshness } : {}),
    });

  const claimById = useMemo(() => {
    const map = new Map<string, EvaluatedClaim>();
    for (const item of claims) {
      map.set(item.claim.id, item);
    }
    return map;
  }, [claims]);

  const filteredFigures = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return figures.filter((fig) => {
      if (kindFilter !== "all" && fig.kind !== kindFilter) return false;
      if (claimFilter !== "all" && !fig.claimIds.includes(claimFilter)) return false;
      if (q === "") return true;
      const claimTexts = fig.claimIds
        .map((id) => {
          const linked = claimById.get(id);
          return linked !== undefined ? formatClaimProsePlain(linked, checks, checkFreshness) : "";
        })
        .filter((text) => text !== "");
      const haystack = [
        fig.checkId,
        resolveTextWithLiveValues(fig.checkTitle, checks ?? {}, {
          ...(checkFreshness !== undefined ? { checkFreshness } : {}),
        }),
        fig.caption !== undefined
          ? resolveTextWithLiveValues(fig.caption, checks ?? {}, {
              ...(checkFreshness !== undefined ? { checkFreshness } : {}),
            })
          : "",
        ...fig.sourceFiles,
        ...claimTexts,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [figures, kindFilter, claimFilter, searchQuery, claimById, checks, checkFreshness]);

  const compareFigures = useMemo(
    () =>
      compareIds
        .map((id) => figures.find((fig) => fig.checkId === id))
        .filter((fig): fig is V2FigureItem => fig !== undefined),
    [compareIds, figures],
  );

  function toggleCompare(checkId: string) {
    setCompareIds((current) => {
      if (current.includes(checkId)) {
        return current.filter((id) => id !== checkId);
      }
      if (current.length >= 2) {
        return [current[1]!, checkId];
      }
      return [...current, checkId];
    });
  }

  return (
    <div className="v2-figures-view">
      <div className="v2-figures-toolbar">
        <div className="v2-search-box">
          <Search size={14} strokeWidth={2} className="v2-muted-icon" aria-hidden="true" />
          <input
            type="search"
            className="v2-search-input"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="Filter figures by title, caption, source, or finding…"
            aria-label="Filter figures"
          />
        </div>

        <div className="v2-segmented" role="group" aria-label="Filter by figure kind">
          {(
            [
              { id: "all", label: "All" },
              { id: "data", label: "Computed" },
              { id: "passage", label: "Paper crops" },
            ] as const
          ).map((option) => (
            <button
              key={option.id}
              type="button"
              className={kindFilter === option.id ? "v2-segmented-btn v2-segmented-btn--active" : "v2-segmented-btn"}
              onClick={() => setKindFilter(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>

        <select
          className="v2-select v2-select--compact"
          value={claimFilter}
          onChange={(event) => setClaimFilter(event.target.value)}
          aria-label="Filter by finding"
        >
          <option value="all">All findings</option>
          {claims.map((item) => (
            <option key={item.claim.id} value={item.claim.id}>
              {truncateLabel(formatClaimProsePlain(item, checks, checkFreshness), 48)}
            </option>
          ))}
        </select>

        {compareFigures.length > 0 && (
          <button
            type="button"
            className="v2-btn v2-btn--ghost v2-btn--sm"
            onClick={() => setCompareIds([])}
          >
            <X size={13} strokeWidth={2} aria-hidden="true" />
            Clear compare ({compareFigures.length}/2)
          </button>
        )}
      </div>

      {compareFigures.length > 0 && (
        <section className="v2-compare-panel" aria-label="Side-by-side figure comparison">
          <div className="v2-compare-header">
            <div className="v2-compare-title">
              <Columns2 size={15} strokeWidth={2} aria-hidden="true" />
              <span>
                Side-by-side comparison ({compareFigures.length} of 2 selected
                {compareFigures.length === 1 ? " — click Compare on a second figure" : ""})
              </span>
            </div>
            <button
              type="button"
              className="v2-icon-btn"
              onClick={() => setCompareIds([])}
              aria-label="Close comparison"
            >
              <X size={15} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
          <div className="v2-compare-grid">
            {compareFigures.map((fig) => {
              const titleText = resolveFigureText(fig.checkTitle);
              const captionText = fig.caption !== undefined ? resolveFigureText(fig.caption) : undefined;
              return (
                <div key={fig.checkId} className="v2-compare-slot">
                  <div className="v2-compare-slot-head">
                    <span className="v2-figure-title">{titleText}</span>
                    <button
                      type="button"
                      className="v2-icon-btn"
                      onClick={() => toggleCompare(fig.checkId)}
                      aria-label={`Remove ${titleText} from comparison`}
                    >
                      <X size={13} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </div>
                  <div className="v2-figure-surface v2-figure-surface--compare">
                    {fig.figureUrl !== undefined ? (
                      <img src={fig.figureUrl} alt={titleText} className="v2-figure-img" />
                    ) : (
                      <div className="v2-figure-empty-surface">No rendered image</div>
                    )}
                  </div>
                  {captionText !== undefined && <p className="v2-figure-caption">{captionText}</p>}
                </div>
              );
            })}
            {compareFigures.length === 1 && (
              <div className="v2-compare-slot v2-compare-slot--placeholder">
                <Columns2 size={20} strokeWidth={1.6} aria-hidden="true" />
                <span>Select a second figure below to compare side-by-side.</span>
              </div>
            )}
          </div>
        </section>
      )}

      {filteredFigures.length === 0 ? (
        <div className="v2-empty-box">
          <p className="v2-empty-title">
            {figures.length === 0 ? "No figures generated yet" : "No figures match the current filters"}
          </p>
          <p className="v2-empty-subtitle">
            {figures.length === 0
              ? "Plots from data checks and cropped figures from papers will appear here automatically."
              : "Try clearing the search query or switching back to All findings."}
          </p>
        </div>
      ) : (
        <div className="v2-figures-grid">
          {filteredFigures.map((fig) => {
            const isComparing = compareIds.includes(fig.checkId);
            const firstClaimId = fig.claimIds[0];
            const firstSource = fig.sourceFiles[0];
            const titleText = resolveFigureText(fig.checkTitle);
            const captionText = fig.caption !== undefined ? resolveFigureText(fig.caption) : undefined;
            return (
              <article
                key={fig.checkId}
                className={isComparing ? "v2-figure-card v2-figure-card--comparing" : "v2-figure-card"}
              >
                <button
                  type="button"
                  className="v2-figure-surface"
                  onClick={() => onInspectCheck(fig.checkId, firstClaimId)}
                  aria-label={`Inspect ${titleText}`}
                >
                  {fig.figureUrl !== undefined ? (
                    <img src={fig.figureUrl} alt={titleText} className="v2-figure-img" loading="lazy" />
                  ) : (
                    <div className="v2-figure-empty-surface">No rendered image</div>
                  )}
                </button>

                <div className="v2-figure-card-body">
                  <div className="v2-figure-card-head">
                    <h3 className="v2-figure-title">{titleText}</h3>
                    <span className={`v2-kind-badge v2-kind-badge--${fig.kind}`}>
                      {fig.kind === "data" ? (
                        <>
                          <FileSpreadsheet size={11} strokeWidth={2} aria-hidden="true" />
                          Computed
                        </>
                      ) : (
                        <>
                          <FileText size={11} strokeWidth={2} aria-hidden="true" />
                          Paper crop
                        </>
                      )}
                    </span>
                  </div>

                  {captionText !== undefined && <p className="v2-figure-caption">{captionText}</p>}

                  {fig.claimIds.length > 0 && (
                    <div className="v2-figure-tags">
                      {fig.claimIds.map((claimId) => {
                        const linkedClaim = claimById.get(claimId);
                        const linkedPlain =
                          linkedClaim !== undefined
                            ? formatClaimProsePlain(linkedClaim, checks, checkFreshness)
                            : undefined;
                        const label =
                          linkedPlain !== undefined
                            ? truncateLabel(linkedPlain, 40)
                            : "Linked finding";
                        return (
                          <button
                            key={claimId}
                            type="button"
                            className="v2-claim-tag"
                            title={linkedPlain}
                            onClick={() => onInspectCheck(fig.checkId, claimId)}
                          >
                            {linkedClaim !== undefined && (
                              <span className={`v2-dot v2-dot--${linkedClaim.primaryStatus}`} aria-hidden="true" />
                            )}
                            <span>{label}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {fig.sourceFiles.length > 0 && (
                    <div className="v2-figure-sources">
                      {fig.sourceFiles.map((file) => (
                        <span key={file} className="v2-source-inline" title={file}>
                          {file}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="v2-figure-card-actions">
                  <button
                    type="button"
                    className={isComparing ? "v2-btn v2-btn--accent-soft v2-btn--xs" : "v2-btn v2-btn--ghost v2-btn--xs"}
                    onClick={() => toggleCompare(fig.checkId)}
                  >
                    <Columns2 size={12} strokeWidth={2} aria-hidden="true" />
                    {isComparing ? "Comparing" : "Compare"}
                  </button>
                  {fig.kind === "passage" && fig.page !== undefined && firstSource !== undefined && (
                    <button
                      type="button"
                      className="v2-btn v2-btn--ghost v2-btn--xs"
                      onClick={() => onOpenSourcePage(firstSource, fig.page!)}
                    >
                      <ExternalLink size={12} strokeWidth={2} aria-hidden="true" />
                      Open PDF p.{fig.page}
                    </button>
                  )}
                  <button
                    type="button"
                    className="v2-btn v2-btn--ghost v2-btn--xs"
                    onClick={() => onInspectCheck(fig.checkId, firstClaimId)}
                  >
                    <Microscope size={12} strokeWidth={2} aria-hidden="true" />
                    Inspect evidence
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
