import { useState, type CSSProperties } from "react";
import { AlertTriangle, LayoutDashboard, RotateCcw, ShieldAlert } from "lucide-react";
import {
  DEFAULT_ACCENT_COLOR,
  DEFAULT_CUSTOM_SIDEBAR_COLOR,
  DEFAULT_NEUTRAL_TONE,
  DEFAULT_BRANDING_THEME,
  LIGHT_SIDEBAR,
  MIN_ACCENT_CONTRAST,
  NEUTRAL_TONES,
  THEME_MODES,
  THEME_SHADES,
  getAccentContrast,
  getResolvedThemeModeVariables,
  isDefaultBrandingTheme,
  normalizeHexColor,
  resolveThemeMode,
  type BrandingTheme,
  type NeutralTone,
  type ThemeModeColors,
  type ThemeModeName,
} from "../../../shared/branding-theme";
import { useI18n } from "../lib/i18n";

interface BrandingColorsSettingsProps {
  theme: BrandingTheme;
  onChange: (theme: BrandingTheme) => void;
  disabled: boolean;
  inputClass: string;
  labelClass: string;
}

const secondaryButtonClass = "inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800";

/** Color picker with a hex field that keeps incomplete input until it is a valid color or loses focus. */
function HexColorInput({ id, value, pickerValue, pickerLabel, inputLabel, placeholder, onChange, onClear, disabled, inputClass }: {
  id: string;
  value: string | null;
  pickerValue: string;
  pickerLabel: string;
  inputLabel?: string;
  placeholder?: string;
  onChange: (color: string) => void;
  /** Called when the field is emptied; without it, the last valid color is kept. */
  onClear?: () => void;
  disabled: boolean;
  inputClass: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);

  return (
    <>
      <input
        type="color"
        value={pickerValue}
        onChange={(event) => {
          setDraft(null);
          onChange(event.target.value.toLowerCase());
        }}
        disabled={disabled}
        aria-label={pickerLabel}
        className="h-10 w-12 shrink-0 cursor-pointer rounded-lg border border-gray-300 bg-white p-1 disabled:cursor-not-allowed dark:border-gray-700 dark:bg-gray-900"
      />
      <input
        id={id}
        type="text"
        value={draft ?? value ?? ""}
        placeholder={placeholder}
        aria-label={inputLabel}
        maxLength={7}
        spellCheck={false}
        onChange={(event) => {
          setDraft(event.target.value);
          const color = normalizeHexColor(event.target.value);
          if (color) onChange(color);
          else if (!event.target.value.trim()) onClear?.();
        }}
        onBlur={() => setDraft(null)}
        disabled={disabled}
        className={`${inputClass} font-mono`}
      />
    </>
  );
}

/**
 * Previews a mode with explicit (non-`dark:`) classes and every color variable
 * set inline, so it shows the draft regardless of the theme currently active.
 */
function ThemePreview({ theme, mode }: { theme: BrandingTheme; mode: ThemeModeName }) {
  const { t } = useI18n();
  const style = getResolvedThemeModeVariables(theme, mode) as CSSProperties;
  const dark = mode === "dark";

  return (
    <div
      style={style}
      data-testid={`settings-theme-preview-${mode}`}
      className={`space-y-3 rounded-lg border p-3 ${dark ? "border-gray-800 bg-gray-950" : "border-gray-200 bg-gray-50"}`}
    >
      <div className="flex gap-3">
        <div
          aria-hidden="true"
          data-testid={`settings-sidebar-preview-${mode}`}
          className="w-32 shrink-0 space-y-1 rounded-md border border-sidebar-edge bg-sidebar p-2 text-xs font-medium"
        >
          <div className="flex items-center gap-1.5 rounded bg-sidebar-highlight/15 px-1.5 py-1.5 text-sidebar-foreground">
            <LayoutDashboard className="size-3.5 shrink-0 text-sidebar-accent" />
            <span className="truncate">{t("components.sidebar.nav.dashboard")}</span>
          </div>
          <div className="flex items-center gap-1.5 px-1.5 py-1.5 text-sidebar-muted">
            <ShieldAlert className="size-3.5 shrink-0" />
            <span className="truncate">{t("components.sidebar.nav.alerts")}</span>
          </div>
        </div>
        <div className={`min-w-0 flex-1 rounded-md border p-3 ${dark ? "border-gray-800 bg-gray-900" : "border-gray-200 bg-white"}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className={`text-sm font-semibold ${dark ? "text-gray-100" : "text-gray-900"}`}>
              {t("pages.settings.themePreviewTitle")}
            </span>
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${dark ? "bg-primary-900/40 text-primary-300" : "bg-primary-50 text-primary-700"}`}>
              {t("pages.settings.themePreviewBadge")}
            </span>
          </div>
          <p className={`mt-1 text-xs ${dark ? "text-gray-400" : "text-gray-500"}`}>{t("pages.settings.themePreviewText")}</p>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <span className="inline-flex h-8 items-center rounded-lg bg-primary-600 px-3 text-xs font-medium text-white">
              {t("pages.settings.themePreviewButton")}
            </span>
            <span className={`text-xs font-medium ${dark ? "text-primary-400" : "text-primary-600"}`}>{t("pages.settings.themePreviewLink")}</span>
          </div>
        </div>
      </div>
      <div className="flex h-4 overflow-hidden rounded-md" aria-hidden="true">
        {THEME_SHADES.map((shade) => (
          <span key={shade} className="flex-1" style={{ backgroundColor: `var(--color-primary-${shade})` }} />
        ))}
      </div>
    </div>
  );
}

// Edits the theme draft; the Settings page saves it together with the other branding settings.
export function BrandingColorsSettings({
  theme,
  onChange,
  disabled,
  inputClass,
  labelClass,
}: BrandingColorsSettingsProps) {
  const { t } = useI18n();

  const updateMode = (mode: ThemeModeName, colors: Partial<ThemeModeColors>) => {
    onChange({ ...theme, [mode]: { ...theme[mode], ...colors } });
  };

  const handleRestoreDefaults = () => {
    onChange(DEFAULT_BRANDING_THEME);
  };

  return (
    <div className="mt-8 border-t border-gray-200 pt-6 dark:border-gray-700">
      <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t("pages.settings.colors")}</h3>
      <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t("pages.settings.colorsDescription")}</p>

      <div className="mt-4 grid gap-6 xl:grid-cols-2">
        {THEME_MODES.map((mode) => {
          const colors = theme[mode];
          const resolved = resolveThemeMode(theme, mode);
          const pickerValue = colors.accent ?? resolved.accent ?? DEFAULT_ACCENT_COLOR;
          const inheritsLight = mode === "dark";
          const contrast = getAccentContrast(theme, mode);
          const minContrast = contrast ? Math.min(contrast.buttonText, contrast.accentText) : null;
          const accentId = `settings-theme-${mode}-accent`;
          const neutralId = `settings-theme-${mode}-neutral`;
          const sidebarId = `settings-theme-${mode}-sidebar`;
          const modeLabel = t(mode === "light" ? "pages.settings.lightMode" : "pages.settings.darkMode");
          const customSidebar = colors.sidebar !== null && colors.sidebar !== LIGHT_SIDEBAR ? colors.sidebar : null;

          return (
            <div key={mode} className="space-y-4" data-testid={`settings-theme-${mode}`}>
              <h4 className="text-sm font-medium text-gray-700 dark:text-gray-300">
                {modeLabel}
              </h4>

              <div className="space-y-2">
                <label htmlFor={accentId} className={labelClass}>
                  {t("pages.settings.accentColor")}
                </label>
                <div className="flex gap-2">
                  <HexColorInput
                    id={accentId}
                    value={colors.accent}
                    pickerValue={pickerValue}
                    pickerLabel={t("pages.settings.accentColorPicker", { mode: modeLabel })}
                    placeholder={inheritsLight && theme.light.accent
                      ? t("pages.settings.sameAsLightMode")
                      : t("pages.settings.defaultColor", { color: DEFAULT_ACCENT_COLOR })}
                    onChange={(accent) => updateMode(mode, { accent })}
                    onClear={() => updateMode(mode, { accent: null })}
                    disabled={disabled}
                    inputClass={inputClass}
                  />
                  {colors.accent && (
                    <button
                      type="button"
                      onClick={() => updateMode(mode, { accent: null })}
                      disabled={disabled}
                      aria-label={t(inheritsLight ? "pages.settings.useLightModeAccent" : "pages.settings.useDefaultAccent")}
                      title={t(inheritsLight ? "pages.settings.useLightModeAccent" : "pages.settings.useDefaultAccent")}
                      className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-gray-300 bg-white text-gray-600 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-300 dark:hover:bg-gray-800"
                    >
                      <RotateCcw className="h-4 w-4" />
                    </button>
                  )}
                </div>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {t(inheritsLight ? "pages.settings.darkAccentHelp" : "pages.settings.accentHelp")}
                </p>
              </div>

              <div className="space-y-2">
                <label htmlFor={neutralId} className={labelClass}>
                  {t("pages.settings.neutralTone")}
                </label>
                <select
                  id={neutralId}
                  value={colors.neutral ?? ""}
                  onChange={(event) => updateMode(mode, { neutral: (event.target.value || null) as NeutralTone | null })}
                  disabled={disabled}
                  className={inputClass}
                >
                  <option value="">
                    {inheritsLight
                      ? t("pages.settings.sameAsLightMode")
                      : t("pages.settings.defaultNeutralTone", { tone: t(`pages.settings.neutralTones.${DEFAULT_NEUTRAL_TONE}`) })}
                  </option>
                  {NEUTRAL_TONES.map((tone) => (
                    <option key={tone} value={tone}>{t(`pages.settings.neutralTones.${tone}`)}</option>
                  ))}
                </select>
              </div>

              <div className="space-y-2">
                <label htmlFor={sidebarId} className={labelClass}>
                  {t("pages.settings.sidebarColor")}
                </label>
                <select
                  id={sidebarId}
                  value={customSidebar ? "custom" : colors.sidebar ?? ""}
                  onChange={(event) => updateMode(mode, {
                    sidebar: event.target.value === "custom" ? DEFAULT_CUSTOM_SIDEBAR_COLOR : event.target.value || null,
                  })}
                  disabled={disabled}
                  className={inputClass}
                >
                  <option value="">{t("pages.settings.sidebarColors.default")}</option>
                  <option value={LIGHT_SIDEBAR}>{t("pages.settings.sidebarColors.light")}</option>
                  <option value="custom">{t("pages.settings.sidebarColors.custom")}</option>
                </select>
                {customSidebar && (
                  <>
                    <div className="flex gap-2">
                      <HexColorInput
                        id={`${sidebarId}-custom`}
                        value={customSidebar}
                        pickerValue={customSidebar}
                        pickerLabel={t("pages.settings.sidebarColorPicker", { mode: modeLabel })}
                        inputLabel={t("pages.settings.sidebarColors.custom")}
                        onChange={(sidebar) => updateMode(mode, { sidebar })}
                        disabled={disabled}
                        inputClass={inputClass}
                      />
                    </div>
                    <p className="text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.sidebarColorHelp")}</p>
                  </>
                )}
              </div>

              <ThemePreview theme={theme} mode={mode} />

              {minContrast !== null && minContrast < MIN_ACCENT_CONTRAST && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-100">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{t("pages.settings.lowAccentContrast", { ratio: minContrast.toFixed(1) })}</span>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-6 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={handleRestoreDefaults}
          disabled={disabled || isDefaultBrandingTheme(theme)}
          className={secondaryButtonClass}
        >
          <RotateCcw className="h-4 w-4" />
          {t("pages.settings.restoreDefaultColors")}
        </button>
      </div>
    </div>
  );
}
