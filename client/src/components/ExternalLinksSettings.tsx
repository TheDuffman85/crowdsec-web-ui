import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import Sortable from "sortablejs";
import { ExternalLink as ExternalLinkIcon, GripVertical, Link2, Plus, RotateCcw, SquarePen, Trash2 } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/Card";
import { Modal } from "./ui/Modal";
import { Switch } from "./ui/Switch";
import { InstanceScopeFields, type ScopableInstance } from "./UsersSettings";
import { cn } from "../lib/utils";
import { useI18n } from "../lib/i18n";
import {
    createExternalLink,
    deleteExternalLink,
    refreshExternalLinks,
    reorderExternalLinks,
    setExternalLinkEnabled,
    translateExternalLinkError,
    updateExternalLink,
    useExternalLinksState,
    type ExternalLink,
} from "../lib/externalLinks";
import {
    DEFAULT_EXTERNAL_LINK_TIME_PADDING_MINUTES,
    EXTERNAL_LINK_PLACEHOLDERS,
    EXTERNAL_LINK_PLACES,
    EXTERNAL_LINK_SAMPLE_VALUES,
    MAX_EXTERNAL_LINK_DESCRIPTION_LENGTH,
    MAX_EXTERNAL_LINK_NAME_LENGTH,
    MAX_EXTERNAL_LINK_TIME_PADDING_MINUTES,
    MAX_EXTERNAL_LINK_URL_LENGTH,
    defaultExternalLinkInput,
    expandExternalLinkUrl,
    isDefaultExternalLinkEdited,
    validateExternalLink,
    type ExternalLinkInput,
    type ExternalLinkPlace,
    type ExternalLinkPlaceholder,
} from "../../../shared/external-links";

const PLACE_KEYS: Record<ExternalLinkPlace, string> = {
    alerts: "components.externalLinks.placeAlerts",
    decisions: "components.externalLinks.placeDecisions",
    ip_inspector: "pages.ipInspector.title",
    source: "tableColumns.source",
    location: "pages.alerts.location",
    as: "tableColumns.as",
    scenario: "tableColumns.scenario",
};

interface ExternalLinksSettingsProps {
    canManage: boolean;
    /** The configured CrowdSec instances; with more than one, a link can be limited to some. */
    instances: ScopableInstance[];
    inputClass: string;
    labelClass: string;
    showToast: (message: string, type?: 'success' | 'danger' | 'info') => void;
}

interface LinkDraft {
    name: string;
    url: string;
    description: string;
    places: ExternalLinkPlace[];
    timePadding: string;
    instanceIds: string[] | null;
}

const primaryButtonClass = "inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60";
const secondaryButtonClass = "inline-flex h-10 items-center justify-center rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800";
const dangerButtonClass = "inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-red-600 px-4 text-sm font-medium text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60";
const iconButtonClass = "rounded-md p-2 text-gray-500 transition-colors hover:bg-gray-200 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-white";

const EMPTY_DRAFT: LinkDraft = {
    name: '',
    url: '',
    description: '',
    places: ['alerts', 'decisions'],
    timePadding: String(DEFAULT_EXTERNAL_LINK_TIME_PADDING_MINUTES),
    instanceIds: null,
};

function toDraft(link: ExternalLink): LinkDraft {
    return {
        name: link.name,
        url: link.url,
        description: link.description ?? '',
        places: link.places,
        timePadding: String(link.time_padding_minutes),
        instanceIds: link.instance_ids,
    };
}

// An empty or partial number is sent as is, so the shared check rejects it like the server does.
function toInput(draft: LinkDraft): Record<keyof ExternalLinkInput, unknown> {
    const padding = draft.timePadding.trim();
    return {
        name: draft.name,
        url: draft.url,
        description: draft.description,
        places: draft.places,
        time_padding_minutes: /^\d+$/.test(padding) ? Number(padding) : padding,
        instance_ids: draft.instanceIds,
    };
}

function moveItem<T>(items: T[], fromIndex: number, toIndex: number): T[] {
    const next = [...items];
    const [item] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, item);
    return next;
}

/** Settings tab that manages the external links. */
export function ExternalLinksSettings({ canManage, instances, inputClass, labelClass, showToast }: ExternalLinksSettingsProps) {
    const { t } = useI18n();
    const { links, loaded } = useExternalLinksState();
    // A dragged order, shown until the server confirms it.
    const [draggedOrder, setDraggedOrder] = useState<ExternalLink[] | null>(null);
    const [editing, setEditing] = useState<{ link: ExternalLink | null; draft: LinkDraft } | null>(null);
    const [formError, setFormError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [pendingDelete, setPendingDelete] = useState<ExternalLink | null>(null);
    const [deleting, setDeleting] = useState(false);
    const [pendingReset, setPendingReset] = useState<ExternalLink | null>(null);
    const [resetting, setResetting] = useState(false);
    const [togglingId, setTogglingId] = useState<string | null>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const focusIdRef = useRef<string | null>(null);
    const urlRef = useRef<HTMLTextAreaElement>(null);
    const orderedLinks = draggedOrder ?? links;
    const instanceIds = instances.map((instance) => instance.id);
    const canReorder = canManage && orderedLinks.length > 1;

    useEffect(() => {
        let active = true;
        // The hook loads the links too; both share the request, and this one reports a failure.
        void refreshExternalLinks().then((succeeded) => {
            if (active && !succeeded) showToast(t("components.externalLinks.loadFailed"), "danger");
        });
        return () => {
            active = false;
        };
        // Loads once when the tab opens.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const saveOrder = async (next: ExternalLink[]) => {
        setDraggedOrder(next);
        try {
            await reorderExternalLinks(next.map((link) => link.id));
        } catch (error) {
            showToast(translateExternalLinkError(error, t) || t("components.externalLinks.reorderFailed"), "danger");
            await refreshExternalLinks();
        } finally {
            // A newer order stays until it is confirmed itself.
            setDraggedOrder((current) => (current === next ? null : current));
        }
    };
    const saveOrderRef = useRef(saveOrder);
    useEffect(() => {
        saveOrderRef.current = saveOrder;
    });
    const orderedLinksRef = useRef(orderedLinks);
    useEffect(() => {
        orderedLinksRef.current = orderedLinks;
    });

    useEffect(() => {
        const list = listRef.current;
        if (!list || !canReorder) return;
        const sortable = new Sortable(list, {
            animation: 150,
            handle: '.drag-handle',
            draggable: '[data-link-id]',
            ghostClass: 'sortable-ghost',
            chosenClass: 'sortable-chosen',
            onEnd: (event) => {
                const { item, from, oldIndex, newIndex } = event;
                if (oldIndex === undefined || newIndex === undefined || oldIndex === newIndex) return;
                // Put the row back where React left it, and let React move it from the new state.
                from.removeChild(item);
                from.insertBefore(item, from.children[oldIndex] ?? null);
                void saveOrderRef.current(moveItem(orderedLinksRef.current, oldIndex, newIndex));
            },
        });
        return () => sortable.destroy();
    }, [canReorder, orderedLinks.length]);

    useEffect(() => {
        const id = focusIdRef.current;
        if (!id) return;
        focusIdRef.current = null;
        const row = Array.from(listRef.current?.children ?? [])
            .find((child) => child instanceof HTMLElement && child.dataset.linkId === id);
        row?.querySelector<HTMLElement>('.drag-handle')?.focus();
    }, [orderedLinks]);

    const moveWithKeyboard = (event: ReactKeyboardEvent, link: ExternalLink, index: number) => {
        const offsets: Record<string, number> = { ArrowUp: -1, ArrowDown: 1 };
        const offset = offsets[event.key];
        if (offset === undefined) return;
        event.preventDefault();
        const target = index + offset;
        if (target < 0 || target >= orderedLinks.length) return;
        focusIdRef.current = link.id;
        void saveOrder(moveItem(orderedLinks, index, target));
    };

    const openEditor = (link: ExternalLink | null) => {
        setFormError(null);
        const draft = link ? toDraft(link) : EMPTY_DRAFT;
        // Instances removed from the configuration can no longer be chosen, so they are dropped.
        if (draft.instanceIds) draft.instanceIds = draft.instanceIds.filter((id) => instanceIds.includes(id));
        setEditing({ link, draft });
    };

    const updateDraft = (changes: Partial<LinkDraft>) => {
        setFormError(null);
        setEditing((current) => (current ? { ...current, draft: { ...current.draft, ...changes } } : current));
    };

    const insertPlaceholder = (placeholder: ExternalLinkPlaceholder) => {
        if (!editing) return;
        const token = `{{${placeholder}}}`;
        const textarea = urlRef.current;
        const url = editing.draft.url;
        const start = textarea?.selectionStart ?? url.length;
        const end = textarea?.selectionEnd ?? url.length;
        updateDraft({ url: `${url.slice(0, start)}${token}${url.slice(end)}` });
        requestAnimationFrame(() => {
            textarea?.focus();
            textarea?.setSelectionRange(start + token.length, start + token.length);
        });
    };

    const save = async () => {
        if (!editing) return;
        let payload: ExternalLinkInput;
        try {
            payload = validateExternalLink(toInput(editing.draft), instanceIds);
        } catch (error) {
            setFormError(translateExternalLinkError(error, t));
            return;
        }
        setSaving(true);
        try {
            const saved = editing.link
                ? await updateExternalLink(editing.link.id, payload)
                : await createExternalLink(payload);
            showToast(t(editing.link ? "components.externalLinks.updated" : "components.externalLinks.created", { name: saved.name }), "success");
            setEditing(null);
        } catch (saveError) {
            setFormError(translateExternalLinkError(saveError, t) || t("components.externalLinks.saveFailed"));
        } finally {
            setSaving(false);
        }
    };

    const confirmDelete = async () => {
        if (!pendingDelete) return;
        setDeleting(true);
        try {
            await deleteExternalLink(pendingDelete.id);
            showToast(t("components.externalLinks.deleted", { name: pendingDelete.name }), "success");
            setPendingDelete(null);
        } catch (error) {
            showToast(translateExternalLinkError(error, t) || t("components.externalLinks.deleteFailed"), "danger");
        } finally {
            setDeleting(false);
        }
    };

    const toggleEnabled = async (link: ExternalLink, enabled: boolean) => {
        setTogglingId(link.id);
        try {
            await setExternalLinkEnabled(link.id, enabled);
        } catch (error) {
            showToast(translateExternalLinkError(error, t) || t("components.externalLinks.saveFailed"), "danger");
        } finally {
            setTogglingId(null);
        }
    };

    const confirmReset = async () => {
        const original = pendingReset && defaultExternalLinkInput(pendingReset.id);
        if (!original) return;
        setResetting(true);
        try {
            const reset = await updateExternalLink(pendingReset.id, original);
            showToast(t("components.externalLinks.updated", { name: reset.name }), "success");
            setPendingReset(null);
        } catch (error) {
            showToast(translateExternalLinkError(error, t) || t("components.externalLinks.saveFailed"), "danger");
        } finally {
            setResetting(false);
        }
    };

    const instanceNames = (ids: string[]) => ids
        .map((id) => instances.find((instance) => instance.id === id)?.name ?? id)
        .join(', ');

    const draft = editing?.draft;
    const placesMissing = draft?.places.length === 0;
    // Offers the instance choice with several instances, or to widen a link limited before others were removed.
    const showInstances = instances.length > 1 || (draft?.instanceIds ?? null) !== null;
    const previewUrl = draft?.url.trim() ? expandExternalLinkUrl(draft.url.trim(), EXTERNAL_LINK_SAMPLE_VALUES) : null;

    return (
        <Card className="overflow-visible">
            <CardHeader className="flex flex-wrap items-start justify-between gap-4 sm:flex-nowrap">
                <div className="min-w-0">
                    <CardTitle>{t("components.externalLinks.title")}</CardTitle>
                    <CardDescription>{t("components.externalLinks.description")}</CardDescription>
                </div>
                <button type="button" onClick={() => openEditor(null)} disabled={!canManage} className={cn(primaryButtonClass, "ms-auto h-8 shrink-0 px-3")}>
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    {t("components.externalLinks.add")}
                </button>
            </CardHeader>
            <CardContent>
                {!loaded && orderedLinks.length === 0 ? (
                    <div className="flex justify-center py-8">
                        <span className="h-6 w-6 animate-spin rounded-full border-2 border-primary-500 border-t-transparent" />
                    </div>
                ) : orderedLinks.length === 0 ? (
                    <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-gray-300 px-4 py-8 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
                        <Link2 className="h-6 w-6" aria-hidden="true" />
                        <p>{t("components.externalLinks.empty")}</p>
                    </div>
                ) : (
                    <div ref={listRef} className="space-y-2" data-testid="external-links-list">
                        {orderedLinks.map((link, index) => (
                            <div
                                key={link.id}
                                data-link-id={link.id}
                                className="flex items-start gap-3 rounded-lg border border-gray-200 bg-gray-50 px-3 py-3 dark:border-gray-700 dark:bg-gray-900/50"
                            >
                                {canManage && (
                                    <button
                                        type="button"
                                        className={`drag-handle mt-0.5 shrink-0 rounded-md p-1 text-gray-400 transition-colors ${
                                            canReorder
                                                ? 'cursor-grab hover:bg-gray-200 hover:text-gray-700 dark:hover:bg-gray-700 dark:hover:text-gray-200'
                                                : 'cursor-not-allowed opacity-40'
                                        }`}
                                        title={t("components.externalLinks.dragToReorder")}
                                        aria-label={t("components.externalLinks.dragToReorderNamed", { name: link.name })}
                                        disabled={!canReorder}
                                        onKeyDown={(event) => moveWithKeyboard(event, link, index)}
                                    >
                                        <GripVertical size={16} aria-hidden="true" />
                                    </button>
                                )}
                                <div className={cn("min-w-0 flex-1", !link.enabled && "opacity-50")}>
                                    <div className="flex flex-wrap items-center gap-2">
                                        <ExternalLinkIcon className="h-4 w-4 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                                        <span id={`external-link-name-${link.id}`} className="truncate text-sm font-medium text-gray-900 dark:text-gray-100">{link.name}</span>
                                    </div>
                                    {link.description && (
                                        <p className="mt-1 text-xs text-gray-600 dark:text-gray-300">{link.description}</p>
                                    )}
                                    <p className="mt-1 truncate font-mono text-xs text-gray-500 dark:text-gray-400" title={link.url}>{link.url}</p>
                                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                        {link.places.map((place) => t(PLACE_KEYS[place])).join(', ')}
                                        {' · '}
                                        {t("components.externalLinks.summaryPadding", { minutes: link.time_padding_minutes })}
                                        {' · '}
                                        {link.instance_ids
                                            ? t("components.externalLinks.summaryInstances", { instances: instanceNames(link.instance_ids) })
                                            : t("components.externalLinks.summaryAllInstances")}
                                    </p>
                                </div>
                                {canManage && (
                                    <div className="flex shrink-0 items-center gap-1">
                                        <Switch
                                            checked={link.enabled}
                                            onCheckedChange={(enabled) => void toggleEnabled(link, enabled)}
                                            ariaLabelledBy={`external-link-name-${link.id}`}
                                            disabled={togglingId === link.id}
                                        />
                                        <button
                                            type="button"
                                            onClick={() => openEditor(link)}
                                            className={iconButtonClass}
                                            title={t("components.externalLinks.edit")}
                                            aria-label={t("components.externalLinks.editNamed", { name: link.name })}
                                        >
                                            <SquarePen className="h-4 w-4" aria-hidden="true" />
                                        </button>
                                        {defaultExternalLinkInput(link.id) ? (
                                            <button
                                                type="button"
                                                onClick={() => setPendingReset(link)}
                                                disabled={!isDefaultExternalLinkEdited(link)}
                                                className={iconButtonClass}
                                                title={t("components.externalLinks.reset")}
                                                aria-label={t("components.externalLinks.resetNamed", { name: link.name })}
                                            >
                                                <RotateCcw className="h-4 w-4" aria-hidden="true" />
                                            </button>
                                        ) : (
                                            <button
                                                type="button"
                                                onClick={() => setPendingDelete(link)}
                                                className={cn(iconButtonClass, "hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/30 dark:hover:text-red-400")}
                                                title={t("components.externalLinks.delete")}
                                                aria-label={t("components.externalLinks.deleteNamed", { name: link.name })}
                                            >
                                                <Trash2 className="h-4 w-4" aria-hidden="true" />
                                            </button>
                                        )}
                                    </div>
                                )}
                            </div>
                        ))}
                    </div>
                )}
            </CardContent>

            <Modal
                isOpen={editing !== null}
                onClose={() => !saving && setEditing(null)}
                title={editing?.link ? t("components.externalLinks.edit") : t("components.externalLinks.add")}
                maxWidth="max-w-2xl"
            >
                {draft && (
                    <form
                        className="space-y-5"
                        noValidate
                        onSubmit={(event) => {
                            event.preventDefault();
                            void save();
                        }}
                    >
                        <div className="space-y-2">
                            <label htmlFor="external-link-name" className={labelClass}>{t("common.name")}</label>
                            <input
                                id="external-link-name"
                                value={draft.name}
                                onChange={(event) => updateDraft({ name: event.target.value })}
                                maxLength={MAX_EXTERNAL_LINK_NAME_LENGTH}
                                placeholder={t("components.externalLinks.namePlaceholder")}
                                disabled={saving}
                                className={inputClass}
                                autoFocus
                            />
                        </div>

                        <div className="space-y-2">
                            <label htmlFor="external-link-url" className={labelClass}>{t("components.externalLinks.url")}</label>
                            <textarea
                                id="external-link-url"
                                ref={urlRef}
                                value={draft.url}
                                onChange={(event) => updateDraft({ url: event.target.value })}
                                maxLength={MAX_EXTERNAL_LINK_URL_LENGTH}
                                rows={3}
                                spellCheck={false}
                                placeholder="https://grafana.example.com/d/crowdsec?var-ip={{ip}}&from={{from_ms}}&to={{to_ms}}"
                                disabled={saving}
                                className={cn(inputClass, "font-mono text-xs")}
                                aria-describedby="external-link-url-help"
                            />
                            <p id="external-link-url-help" className="text-xs text-gray-500 dark:text-gray-400">{t("components.externalLinks.urlHelp")}</p>
                            <div role="group" aria-label={t("components.externalLinks.placeholders")} className="flex flex-wrap gap-1.5">
                                {EXTERNAL_LINK_PLACEHOLDERS.map((placeholder) => {
                                    const description = t(`components.externalLinks.placeholder.${placeholder}`);
                                    return (
                                        <button
                                            key={placeholder}
                                            type="button"
                                            onClick={() => insertPlaceholder(placeholder)}
                                            disabled={saving}
                                            title={description}
                                            aria-label={t("components.externalLinks.insertPlaceholder", { placeholder: `{{${placeholder}}}`, description })}
                                            className="rounded-md border border-gray-300 bg-white px-2 py-1 font-mono text-xs text-gray-700 transition-colors hover:border-primary-400 hover:text-primary-700 disabled:opacity-60 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200 dark:hover:border-primary-500 dark:hover:text-primary-300"
                                        >
                                            {`{{${placeholder}}}`}
                                        </button>
                                    );
                                })}
                            </div>
                            {previewUrl && (
                                <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-900/50">
                                    <p className="text-xs font-medium text-gray-500 dark:text-gray-400">{t("components.externalLinks.preview")}</p>
                                    <p className="mt-1 break-all font-mono text-xs text-gray-700 dark:text-gray-200" data-testid="external-link-preview">{previewUrl}</p>
                                </div>
                            )}
                        </div>

                        <div className="space-y-2">
                            <label htmlFor="external-link-description" className={labelClass}>{t("components.externalLinks.descriptionLabel")}</label>
                            <input
                                id="external-link-description"
                                value={draft.description}
                                onChange={(event) => updateDraft({ description: event.target.value })}
                                maxLength={MAX_EXTERNAL_LINK_DESCRIPTION_LENGTH}
                                disabled={saving}
                                className={inputClass}
                                aria-describedby="external-link-description-help"
                            />
                            <p id="external-link-description-help" className="text-xs text-gray-500 dark:text-gray-400">{t("components.externalLinks.descriptionHelp")}</p>
                        </div>

                        <fieldset className="space-y-2" aria-describedby="external-link-places-help">
                            <legend className={labelClass}>{t("components.externalLinks.places")}</legend>
                            <div className="flex flex-wrap gap-x-6 gap-y-2 pt-1">
                                {EXTERNAL_LINK_PLACES.map((place) => (
                                    <label key={place} htmlFor={`external-link-place-${place}`} className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
                                        <input
                                            id={`external-link-place-${place}`}
                                            type="checkbox"
                                            checked={draft.places.includes(place)}
                                            onChange={(event) => updateDraft({
                                                places: EXTERNAL_LINK_PLACES.filter((candidate) => (
                                                    candidate === place ? event.target.checked : draft.places.includes(candidate)
                                                )),
                                            })}
                                            disabled={saving}
                                            className="h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                                        />
                                        <span>{t(PLACE_KEYS[place])}</span>
                                    </label>
                                ))}
                            </div>
                            {placesMissing ? (
                                <p id="external-link-places-help" className="text-xs text-red-600 dark:text-red-400" role="alert">
                                    {t("components.externalLinks.error.invalidPlaces")}
                                </p>
                            ) : (
                                <p id="external-link-places-help" className="text-xs text-gray-500 dark:text-gray-400">{t("components.externalLinks.placesHelp")}</p>
                            )}
                        </fieldset>

                        <div className="space-y-2">
                            <label htmlFor="external-link-padding" className={labelClass}>{t("components.externalLinks.timePadding")}</label>
                            <input
                                id="external-link-padding"
                                type="number"
                                inputMode="numeric"
                                min={0}
                                max={MAX_EXTERNAL_LINK_TIME_PADDING_MINUTES}
                                step={1}
                                value={draft.timePadding}
                                onChange={(event) => updateDraft({ timePadding: event.target.value })}
                                disabled={saving}
                                className={cn(inputClass, "max-w-40")}
                                aria-describedby="external-link-padding-help"
                            />
                            <p id="external-link-padding-help" className="text-xs text-gray-500 dark:text-gray-400">{t("components.externalLinks.timePaddingHelp")}</p>
                        </div>

                        {showInstances && (
                            <InstanceScopeFields
                                idPrefix="external-link-instance"
                                label={t("components.externalLinks.instances")}
                                legendClass={labelClass}
                                description={t("components.externalLinks.instancesDescription")}
                                instances={instances}
                                value={draft.instanceIds}
                                onChange={(instanceIds) => updateDraft({ instanceIds })}
                                disabled={saving}
                            />
                        )}

                        {formError && (
                            <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
                                {formError}
                            </p>
                        )}

                        <div className="flex justify-end gap-2">
                            <button type="button" onClick={() => setEditing(null)} disabled={saving} className={secondaryButtonClass}>
                                {t("common.cancel")}
                            </button>
                            <button type="submit" disabled={saving || placesMissing} className={primaryButtonClass}>
                                {saving ? t("common.saving") : t("common.save")}
                            </button>
                        </div>
                    </form>
                )}
            </Modal>

            <Modal
                isOpen={pendingReset !== null}
                onClose={() => !resetting && setPendingReset(null)}
                title={t("components.externalLinks.reset")}
            >
                {pendingReset && (
                    <div className="space-y-5">
                        <p className="text-sm text-gray-700 dark:text-gray-200">
                            {t("components.externalLinks.resetConfirm", { name: pendingReset.name })}
                        </p>
                        <div className="flex justify-end gap-2">
                            <button type="button" onClick={() => setPendingReset(null)} disabled={resetting} className={secondaryButtonClass}>
                                {t("common.cancel")}
                            </button>
                            <button type="button" onClick={() => void confirmReset()} disabled={resetting} className={primaryButtonClass}>
                                <RotateCcw className="h-4 w-4" aria-hidden="true" />
                                {t("common.reset")}
                            </button>
                        </div>
                    </div>
                )}
            </Modal>

            <Modal
                isOpen={pendingDelete !== null}
                onClose={() => !deleting && setPendingDelete(null)}
                title={t("components.externalLinks.delete")}
            >
                {pendingDelete && (
                    <div className="space-y-5">
                        <p className="text-sm text-gray-700 dark:text-gray-200">
                            {t("components.externalLinks.deleteConfirm", { name: pendingDelete.name })}
                        </p>
                        <div className="flex justify-end gap-2">
                            <button type="button" onClick={() => setPendingDelete(null)} disabled={deleting} className={secondaryButtonClass}>
                                {t("common.cancel")}
                            </button>
                            <button type="button" onClick={() => void confirmDelete()} disabled={deleting} className={dangerButtonClass}>
                                <Trash2 className="h-4 w-4" aria-hidden="true" />
                                {deleting ? t("common.deleting") : t("common.delete")}
                            </button>
                        </div>
                    </div>
                )}
            </Modal>
        </Card>
    );
}
