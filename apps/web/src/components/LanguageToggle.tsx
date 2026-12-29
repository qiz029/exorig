import React from 'react';
import { Globe } from 'lucide-react';
import { useI18n, type Locale } from '../i18n/I18nContext';

interface LanguageToggleProps {
  compact?: boolean;
  className?: string;
}

export const LanguageToggle: React.FC<LanguageToggleProps> = ({ compact = false, className = '' }) => {
  const { locale, setLocale, t } = useI18n();

  const renderBtn = (target: Locale, label: string) => {
    const active = locale === target;
    return (
      <button
        key={target}
        type="button"
        data-testid={`lang-btn-${target}`}
        aria-pressed={active}
        onClick={() => setLocale(target)}
        className={`min-h-[28px] px-2 rounded-md text-[12px] font-medium transition cursor-pointer ${
          active
            ? 'bg-white/[0.12] text-[#F4F6FA]'
            : 'text-[#8490A4] hover:text-[#CBD5E1]'
        }`}
      >
        {label}
      </button>
    );
  };

  return (
    <div
      role="group"
      aria-label={t('lang.switch')}
      data-testid="language-toggle"
      className={`inline-flex items-center gap-0.5 rounded-lg border border-white/[0.1] bg-[#0F1219] p-0.5 shrink-0 ${className}`}
    >
      {!compact && <Globe className="w-3.5 h-3.5 text-[#8490A4] ml-1.5 mr-0.5 hidden sm:block" />}
      {renderBtn('en', 'EN')}
      {renderBtn('zh', '中文')}
    </div>
  );
};
