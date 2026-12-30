import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../../shared/api/apiFetch";
import { anyErrorText } from "../../../shared/api/errorText";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { type Bbox, type PlaceResult, placeSearchQuery } from "../api";
import { RowMenu, type RowMenuItem } from "../../../shared/ui/RowMenu";
import { CheckIcon, PlusIcon } from "./icons";
import { inBbox, limitsSearch } from "./searchArea";
import { wishlistSaveStatus, type SaveStatus } from "../../wishlist/saveStatus";

interface Props {
  near: [number, number] | null;
  /**
   * Bounding box of the anchor's area; the search is limited to it when present. Without a find in it, or
   * on request, the search runs again without the box and marks what lies outside.
   */
  bbox?: Bbox | null;
  /** Adds the place; resolving to `false` means the write failed, so the place is not marked as added. */
  onPick: (place: PlaceResult) => void | boolean | Promise<void | boolean>;
  /** Ids of places already on the day; when given, the added state follows it instead of this session's clicks. */
  addedIds?: ReadonlySet<string>;
  /** Shown next to the search field after `onPick` resolved to `false`. */
  failedText?: string;
  /** Reports while the failure notice above is shown, so the parent does not announce the same failure again. */
  onPickFailedChange?: (failed: boolean) => void;
  /** Collects the result as a candidate for a vote (editors). */
  onAddToVote?: (place: PlaceResult) => void;
  /** Saves a result to the trip wishlist (editors; not offered on the wishlist page itself). */
  onSaveToWishlist?: (place: PlaceResult) => Promise<"saved" | "already"> | void;
  /** Visible label of the search field; defaults to the stop wording. */
  label?: string;
  /** Accessible name of a result's add button; defaults to the stop wording. */
  resultLabel?: (name: string) => string;
  /** Text the search field starts with (searched right away, e.g. a title to look up). */
  initialText?: string;
  /** Focus the search field when it mounts (after the user asked to search). */
  autoFocus?: boolean;
}

/** Search a place and add it to the day. */
export function AddStop({ near, bbox = null, onPick, addedIds: dayAddedIds, failedText, onPickFailedChange, onAddToVote, onSaveToWishlist, label, resultLabel, initialText, autoFocus }: Props) {
  const { t } = useTranslation("day");
  const [text, setText] = useState(initialText ?? "");
  const [q, setQ] = useState("");
  const [saved, setSaved] = useState<SaveStatus | null>(null);
  // Bumped when the search text changes, so a save that resolves later is dropped.
  const searchEpoch = useRef(0);
  const [pickedIds, setPickedIds] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [pickFailed, setPickFailed] = useState(false);
  // Reports the notice only while it is on screen; leaving the screen (or a new search) reports false.
  // A layout effect, so the parent hears of the failure before the browser paints (no frame with both notices).
  useLayoutEffect(() => {
    if (!pickFailed || !failedText) return;
    onPickFailedChange?.(true);
    return () => onPickFailedChange?.(false);
  }, [pickFailed, failedText, onPickFailedChange]);
  // The query the user asked to search further away for.
  const [widerFor, setWiderFor] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const online = useOnlineStatus();

  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(t);
  }, [text]);

  const enabled = online && q.length >= 2;
  const bounded = useQuery({ ...placeSearchQuery(q, near, bbox), enabled });
  // The box the results really come from; null when there is nothing wider to search.
  const area = bbox && limitsSearch(bbox) ? bbox : null;
  const nothingInArea = bounded.data?.length === 0;
  const wider = enabled && area !== null && (nothingInArea || widerFor === q);
  const unbounded = useQuery({ ...placeSearchQuery(q, near), enabled: wider });
  // The results from the area stay until wider ones arrive, and when the wider search fails.
  const widerResults = wider && unbounded.data?.length ? unbounded.data : null;
  const results = enabled ? (widerResults ?? bounded.data) : undefined;
  const error = !enabled ? null : bounded.isError ? bounded.error : wider && unbounded.isError ? unbounded.error : null;
  const offerWider = enabled && area !== null && (wider ? unbounded.isError : !!bounded.data?.length);
  const status = () => {
    if (widerResults) return t(nothingInArea ? "add.nothingInArea" : "add.includingWider");
    if (wider && unbounded.isLoading) return t("add.searchingWider");
    const nothing = wider ? nothingInArea && unbounded.data?.length === 0 : area === null && nothingInArea;
    return enabled && nothing ? t("add.noPlaces") : "";
  };
  const message = status();
  const failure = (error: unknown) => {
    if (!(error instanceof ApiError)) return anyErrorText(error);
    if (error.status === 503) return t("add.notSetUp");
    if (error.status === 429) return t("add.rate");
    if (error.status === 422) return t("add.invalidSearch");
    return t("add.failed");
  };

  return (
    <div className="add-stop">
      <label htmlFor={id} className="add-stop__label">
        {label ?? t("add.label")}
      </label>
      <input
        ref={input}
        id={id}
        type="search"
        className="add-stop__input"
        aria-label={t("add.search")}
        placeholder={t("add.placeholder")}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          searchEpoch.current += 1;
          setSaved(null);
          setPickFailed(false);
        }}
        autoComplete="off"
        disabled={!online}
        autoFocus={autoFocus}
      />
      {!online && <p className="day-sheet__hint">{t("add.needsConnection")}</p>}
      {error && (
        <p role="alert" className="day-sheet__notice">
          {failure(error)}
        </p>
      )}
      {/* Always mounted, so screen readers hear the text change. */}
      <p role="status" className={message ? "day-sheet__hint" : "visually-hidden"}>
        {message}
      </p>
      {pickFailed && failedText && (
        <p role="alert" className="day-sheet__notice">
          {failedText}
        </p>
      )}
      <div className="add-stop__results">
        {saved && (
          <p role={saved.error ? "alert" : "status"} className={saved.error ? "day-sheet__notice" : "day-sheet__hint"}>
            {saved.text}
          </p>
        )}
        {results?.map((p) => {
          const isAdded = (dayAddedIds ?? pickedIds).has(p.id);
          const isPending = pending.has(p.id);
          const outside = widerResults !== null && area !== null && !inBbox(area, [p.longitude, p.latitude]);
          const metaId = `${id}-${p.id}`;
          const menu: RowMenuItem[] = [];
          if (onSaveToWishlist)
            menu.push({
              key: "wishlist",
              label: t("wishlist:saveToWishlist"),
              onSelect: () => {
                const epoch = searchEpoch.current;
                void wishlistSaveStatus(() => onSaveToWishlist(p), p.name, t).then((s) => {
                  if (epoch === searchEpoch.current) setSaved(s);
                });
              },
            });
          if (onAddToVote) menu.push({ key: "vote", label: t("add.addToVote"), onSelect: () => onAddToVote(p) });
          return (
            <div key={p.id} className="add-stop__row">
              <button
                type="button"
                className="add-stop__result"
                aria-label={isAdded ? t("add.added", { name: p.name }) : resultLabel ? resultLabel(p.name) : t("add.addPlace", { name: p.name })}
                aria-describedby={outside ? metaId : undefined}
                disabled={isAdded || isPending}
                aria-busy={isPending || undefined}
                onClick={() => {
                  setPickFailed(false);
                  setPending((ids) => new Set(ids).add(p.id));
                  void (async () => {
                    try {
                      if ((await onPick(p)) === false) {
                        setPickFailed(true);
                        return;
                      }
                      setPickedIds((ids) => new Set(ids).add(p.id));
                      setText("");
                      setQ("");
                    } finally {
                      setPending((ids) => {
                        const next = new Set(ids);
                        next.delete(p.id);
                        return next;
                      });
                    }
                  })();
                }}
              >
                <span className="stop-row__text">
                  <span className="stop-row__name">{p.name}</span>
                  <span id={metaId} className="stop-row__meta">
                    {[outside && t("add.outside"), p.address ?? p.country_code].filter(Boolean).join(" · ")}
                  </span>
                </span>
                {isAdded ? <CheckIcon /> : <PlusIcon />}
              </button>
              {menu.length > 0 && <RowMenu label={t("add.moreActions", { name: p.name })} items={menu} />}
            </div>
          );
        })}
        {offerWider && (
          <button
            type="button"
            className="day-sheet__text-button"
            onClick={() => {
              // The button goes away: focus moves to the field rather than to the page.
              input.current?.focus({ preventScroll: true });
              if (wider) void unbounded.refetch();
              else setWiderFor(q);
            }}
          >
            {t("add.searchWider")}
          </button>
        )}
      </div>
    </div>
  );
}
