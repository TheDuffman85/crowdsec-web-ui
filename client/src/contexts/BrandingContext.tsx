import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { BrandingContext, type BrandingContextValue } from "./branding-context";
import {
  applyDocumentBranding,
  applyThemeBranding,
  fetchBranding,
  getInitialBranding,
  type PublicBranding,
} from "../lib/branding";
import { applyFontPreset, loadFontPreset, resolveFontPreset } from "../lib/font";
import { useI18n } from "../lib/i18n";

export function BrandingProvider({ children }: { children: ReactNode }) {
  const { language } = useI18n();
  const [branding, setBranding] = useState<PublicBranding>(getInitialBranding);
  const fontPreset = resolveFontPreset(branding.font, language);

  const refreshBranding = useCallback(async () => {
    setBranding(await fetchBranding());
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchBranding()
      .then((nextBranding) => {
        if (!cancelled) setBranding(nextBranding);
      })
      .catch(() => {
        // Keep the injected or default branding when the request fails.
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    applyDocumentBranding(branding);
  }, [branding]);

  useEffect(() => {
    applyThemeBranding(branding.theme);
  }, [branding.theme]);

  useEffect(() => {
    applyFontPreset(fontPreset);
    if (!fontPreset) return;

    loadFontPreset(fontPreset).catch((error) => {
      console.error(`Failed to load ${fontPreset.label}`, error);
    });
  }, [fontPreset]);

  const value = useMemo<BrandingContextValue>(
    () => ({ ...branding, setBranding, refreshBranding }),
    [branding, refreshBranding],
  );

  return <BrandingContext.Provider value={value}>{children}</BrandingContext.Provider>;
}
