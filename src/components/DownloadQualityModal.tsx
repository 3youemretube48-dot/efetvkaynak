import { useEffect, useRef, useState } from 'react';
import { Check, Download, HardDrive, Sparkles, X } from 'lucide-react';
import type { DownloadQualityPreset } from '../types/iptv';
import { DOWNLOAD_QUALITY_OPTIONS } from '../services/downloadService';
import { useI18n } from '../i18n/I18nContext';
import { ResilientImage } from './MediaArtwork';

interface DownloadQualityModalProps {
  isOpen: boolean;
  title: string;
  subtitle?: string;
  poster?: string;
  defaultQuality?: DownloadQualityPreset;
  onSelectQuality: (quality: DownloadQualityPreset) => void;
  onClose: () => void;
}

export function DownloadQualityModal({
  isOpen,
  title,
  subtitle,
  poster,
  defaultQuality = 'source',
  onSelectQuality,
  onClose,
}: DownloadQualityModalProps) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<DownloadQualityPreset>(defaultQuality);
  const startBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setSelected(defaultQuality);
    const timer = window.setTimeout(() => {
      startBtnRef.current?.focus();
    }, 40);
    return () => window.clearTimeout(timer);
  }, [isOpen, defaultQuality]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const getOptionCopy = (preset: DownloadQualityPreset) => {
    switch (preset) {
      case 'source':
        return {
          label: t('downloads.qualitySource'),
          desc: t('downloads.qualitySourceDesc'),
        };
      case '1080p':
        return {
          label: t('downloads.quality1080p'),
          desc: t('downloads.quality1080pDesc'),
        };
      case '720p':
        return {
          label: t('downloads.quality720p'),
          desc: t('downloads.quality720pDesc'),
        };
      case '480p':
        return {
          label: t('downloads.quality480p'),
          desc: t('downloads.quality480pDesc'),
        };
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-md p-0 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={t('downloads.qualityModalTitle')}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-lg rounded-t-2xl sm:rounded-2xl bg-[#11131B] border border-white/12 shadow-2xl shadow-black/80 overflow-hidden"
      >
        {/* Header with media preview */}
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-start justify-between gap-3">
          <div className="flex items-center gap-3.5 min-w-0">
            {poster ? (
              <div className="w-11 h-16 rounded-lg overflow-hidden bg-[#181B24] border border-white/10 shrink-0">
                <ResilientImage
                  src={poster}
                  alt={title}
                  fallbackTitle={title}
                  fallbackKind="movie"
                  className="w-full h-full object-cover"
                />
              </div>
            ) : (
              <div className="w-11 h-11 rounded-xl bg-[#E50914]/15 border border-[#E50914]/35 flex items-center justify-center shrink-0">
                <Download className="w-5 h-5 text-[#E50914]" />
              </div>
            )}
            <div className="min-w-0 space-y-0.5">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-400 inline-flex items-center gap-1">
                <Sparkles className="w-3 h-3" />
                {t('downloads.unlimitedBadge')}
              </p>
              <h2 className="font-display text-base sm:text-lg font-bold text-white truncate">
                {t('downloads.qualityModalTitle')}
              </h2>
              <p className="text-xs text-[#C4C9D6] truncate">
                {title}
                {subtitle ? ` · ${subtitle}` : ''}
              </p>
            </div>
          </div>

          <button
            type="button"
            data-focusable="true"
            onClick={onClose}
            aria-label={t('common.close')}
            className="w-9 h-9 rounded-lg bg-white/[0.06] hover:bg-white/[0.14] text-[#9CA3B2] hover:text-white flex items-center justify-center transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Quality options */}
        <div className="p-5 space-y-2.5">
          <p className="text-xs text-[#9CA3B2] leading-relaxed pb-1">
            {t('downloads.qualityModalDesc')}
          </p>

          {DOWNLOAD_QUALITY_OPTIONS.map((opt) => {
            const copy = getOptionCopy(opt.id);
            const isSelected = selected === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                data-focusable="true"
                onClick={() => setSelected(opt.id)}
                className={`w-full min-h-[58px] px-4 py-3 rounded-xl border text-left flex items-center justify-between gap-3 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914] ${
                  isSelected
                    ? 'bg-[#E50914]/15 border-[#E50914] text-white shadow-[0_8px_24px_-12px_rgba(229,9,20,0.65)]'
                    : 'bg-[#161923] border-white/[0.08] hover:border-white/25 hover:bg-[#1B1F2B] text-[#E4E7F0]'
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <HardDrive
                    className={`w-4 h-4 shrink-0 ${
                      isSelected ? 'text-[#E50914]' : 'text-[#8B93A7]'
                    }`}
                  />
                  <div className="min-w-0">
                    <p className="text-sm font-semibold truncate">{copy.label}</p>
                    <p className="text-xs text-[#9CA3B2] truncate">{copy.desc}</p>
                  </div>
                </div>
                <span
                  className={`w-5 h-5 rounded-full flex items-center justify-center border shrink-0 transition-colors ${
                    isSelected
                      ? 'bg-[#E50914] border-[#E50914] text-white'
                      : 'border-white/25 bg-black/30'
                  }`}
                >
                  {isSelected && <Check className="w-3 h-3" />}
                </span>
              </button>
            );
          })}
        </div>

        {/* Footer */}
        <div className="px-5 py-4 border-t border-white/[0.08] bg-[#0C0E14] flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2.5 safe-area-bottom">
          <button
            type="button"
            data-focusable="true"
            onClick={onClose}
            className="min-h-[44px] px-4 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 text-xs sm:text-sm font-semibold text-[#D0D5E0] hover:text-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
          >
            {t('common.cancel')}
          </button>
          <button
            ref={startBtnRef}
            type="button"
            data-focusable="true"
            onClick={() => {
              onSelectQuality(selected);
            }}
            className="min-h-[44px] px-5 rounded-xl bg-[#E50914] hover:bg-[#F6121D] active:scale-[0.98] text-white text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-2 shadow-[0_12px_28px_-10px_rgba(229,9,20,0.75)] transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <Download className="w-4 h-4 shrink-0" />
            <span>{t('downloads.startDownload')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
