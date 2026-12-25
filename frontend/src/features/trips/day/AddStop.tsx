import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../../shared/api/apiFetch";
import { anyErrorText } from "../../../shared/api/errorText";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { type Bbox, type PlaceResult, placeSearchQuery } from "../api";
import { RowMenu, type RowMenuItem } from "../../../shared/ui/RowMenu";
import { CheckIcon, PlusIcon } from "./icons";
import { wishlistSaveStatus, type SaveStatus } from "../../wishlist/saveStatus";

interface Props {
  near: [number, number] | null;
  /** Bounding box of the anchor's area; the search is biased to it when present. */
  bbox?: Bbox | null;
  /** Adds the place; resolving to `false` means the write failed, so the place is not marked as added. */
  onPick: (place: PlaceResult) => void | boolean | Promise<void | boolean>;
  /** Ids of places already on the day; when given, the added state follows it instead of this session's clicks. */
  addedIds?: ReadonlySet<string>;
  /** Shown next to the search field after `onPick` resolved to `false`. */
  failedText?: string;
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
export function AddStop({ near, bbox = null, onPick, addedIds: dayAddedIds, failedText, onAddToVote, onSaveToWishlist, label, resultLabel, initialText, autoFocus }: Props) {
  const { t } = useTranslation("day");
  const [text, setText] = useState(initialText ?? "");
  const [q, setQ] = useState("");
  const [saved, setSaved] = useState<SaveStatus | null>(null);
  const [pickedIds, setPickedIds] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [pickFailed, setPickFailed] = useState(false);
  const id = useId();
  const online = useOnlineStatus();

  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(t);
  }, [text]);

  const enabled = online && q.length >= 2;
  const results = useQuery({ ...placeSearchQuery(q, near, bbox), enabled });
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
        id={id}
        type="search"
        className="add-stop__input"
        aria-label={t("add.search")}
        placeholder={t("add.placeholder")}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setSaved(null);
          setPickFailed(false);
        }}
        autoComplete="off"
        disabled={!online}
        autoFocus={autoFocus}
      />
      {!online && <p className="day-sheet__hint">{t("add.needsConnection")}</p>}
      {enabled && results.isError && (
        <p role="alert" className="day-sheet__notice">
          {failure(results.error)}
        </p>
      )}
      {enabled && results.data?.length === 0 && <p className="day-sheet__hint">{t("add.noPlaces")}</p>}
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
        {enabled &&
          results.data?.map((p) => {
            const isAdded = (dayAddedIds ?? pickedIds).has(p.id);
            const isPending = pending.has(p.id);
            const menu: RowMenuItem[] = [];
            if (onSaveToWishlist)
              menu.push({
                key: "wishlist",
                label: t("wishlist:saveToWishlist"),
                onSelect: () => {
                  void wishlistSaveStatus(() => onSaveToWishlist(p), p.name, t).then(setSaved);
                },
              });
            if (onAddToVote) menu.push({ key: "vote", label: t("add.addToVote"), onSelect: () => onAddToVote(p) });
            return (
              <div key={p.id} className="add-stop__row">
                <button
                  type="button"
                  className="add-stop__result"
                  aria-label={isAdded ? t("add.added", { name: p.name }) : resultLabel ? resultLabel(p.name) : t("add.addPlace", { name: p.name })}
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
                    <span className="stop-row__meta">{p.address ?? p.country_code}</span>
                  </span>
                  {isAdded ? <CheckIcon /> : <PlusIcon />}
                </button>
                {menu.length > 0 && <RowMenu label={t("add.moreActions", { name: p.name })} items={menu} />}
              </div>
            );
          })}
      </div>
    </div>
  );
}
