import React, { useEffect, useState } from 'react';
import type { ElectronAPI } from '../../../shared/types/ipc';
import { sanitizeUserPaths } from '../../../shared/path-sanitizer';
import { useLocaleStrings } from '../../i18n/locale-strings';
import yumeshelfIcon from '../../../assets/yumeshelf_icon.png';

export interface AboutContentProps {
  electronAPI?: ElectronAPI;
  version?: string;
}

interface CreditItem {
  title: string;
  author: string;
  url: string;
  description: string;
}

const CREDITS: CreditItem[] = [
  {
    title: 'Detect-It-Easy / XPEViewer',
    author: 'by horsicq',
    url: 'https://github.com/horsicq/Detect-It-Easy',
    description: 'Binary inspection heuristics, PE structure analysis, and engine signatures.',
  },
  {
    title: 'XUnity.AutoTranslator',
    author: 'by bbepis',
    url: 'https://github.com/bbepis/XUnity.AutoTranslator',
    description: 'Unity runtime translation architecture and plugin hooking models.',
  },
  {
    title: 'BepInEx',
    author: 'by BepInEx Team',
    url: 'https://github.com/BepInEx/BepInEx',
    description: 'Unity and .NET modding and runtime injection framework.',
  },
  {
    title: '@hyrious/marshal',
    author: 'by hyrious (MIT)',
    url: 'https://github.com/hyrious/marshal',
    description: 'Ruby Marshal 4.8 serialization and binary parser reference.',
  },
  {
    title: 'rpgm-archive-decrypter',
    author: 'by savannstm',
    url: 'https://github.com/RPG-Maker-Translation-Tools/rpgm-archive-decrypter',
    description: 'RGSSAD, RGSS2A, and RGSS3A encrypted archive format specification.',
  },
];

export const AboutContent: React.FC<AboutContentProps> = ({
  electronAPI,
  version: propVersion,
}) => {
  const [appVersion, setAppVersion] = useState<string>(propVersion ?? '');
  const strings = useLocaleStrings();
  const localizedCredits: CreditItem[] = [
    {
      ...CREDITS[0],
      description: strings.about_credit_die_desc || CREDITS[0].description,
    },
    {
      ...CREDITS[1],
      description: strings.about_credit_xunity_desc || CREDITS[1].description,
    },
    {
      ...CREDITS[2],
      description: strings.about_credit_bepinex_desc || CREDITS[2].description,
    },
    {
      ...CREDITS[3],
      description: strings.about_credit_marshal_desc || CREDITS[3].description,
    },
    {
      ...CREDITS[4],
      description: strings.about_credit_rpgmad_desc || CREDITS[4].description,
    },
  ];

  const api = electronAPI ?? (typeof window !== 'undefined' ? window.electronAPI : undefined);

  useEffect(() => {
    if (propVersion) {
      setAppVersion(propVersion);
      return;
    }
    let isMounted = true;
    void api?.getAppVersion?.()
      .then((v) => {
        if (isMounted && v) setAppVersion(v);
      })
      .catch((err) => {
        console.warn('[AboutModal] Failed to retrieve application version:', {
          error: sanitizeUserPaths(err instanceof Error ? err.message : String(err)),
        });
      });
    return () => {
      isMounted = false;
    };
  }, [propVersion, api]);

  const handleOpenLink = (e: React.MouseEvent<HTMLAnchorElement>, url: string) => {
    e.preventDefault();
    if (api?.openExternalUrl) {
      void Promise.resolve(api.openExternalUrl(url)).catch((err) => {
        console.warn('[AboutModal] Failed to open external URL:', {
          url: sanitizeUserPaths(url),
          error: sanitizeUserPaths(err instanceof Error ? err.message : String(err)),
          stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
        });
      });
    }
  };

  return (
    <div className="about-body">
      <div className="about-brand">
        <img
          src={yumeshelfIcon}
          alt="YumeShelf"
          width={64}
          height={64}
          className="about-icon"
        />
        <div className="about-brand-text">
          <h3>
            <a
              href="https://github.com/loerei/YumeShelf"
              className="about-title-link"
              onClick={(e) => handleOpenLink(e, 'https://github.com/loerei/YumeShelf')}
              target="_blank"
              rel="noopener noreferrer"
            >
              {strings.title || 'YumeShelf'}
            </a>
          </h3>
          <p className="about-version">{appVersion ? `Version ${appVersion}` : 'Desktop Library'}</p>
          <p className="about-tagline">
            {strings.about_tagline ||
              'A minimalist game library and launcher for your personal collection.'}
          </p>
          <p className="about-author">
            Created by{' '}
            <a
              href="https://github.com/loerei"
              className="about-external-link"
              onClick={(e) => handleOpenLink(e, 'https://github.com/loerei')}
              target="_blank"
              rel="noopener noreferrer"
            >
              loerei
            </a>
          </p>
        </div>
      </div>

      <div className="about-credits-section">
        <h4>{strings.about_credits_heading || 'Acknowledgements & Credits'}</h4>
        <p className="about-credits-intro">
          {strings.about_credits_intro ||
            'YumeShelf and the YumeEngine core parser are built upon foundational open-source engineering and heuristics from the community:'}
        </p>
        {localizedCredits.map((credit) => (
          <div key={credit.title} className="about-credit-card">
            <div className="about-credit-header">
              <a
                href={credit.url}
                className="about-external-link"
                onClick={(e) => handleOpenLink(e, credit.url)}
                target="_blank"
                rel="noopener noreferrer"
              >
                {credit.title}
              </a>
              <span className="about-credit-author">{credit.author}</span>
            </div>
            <p className="about-credit-desc">{credit.description}</p>
          </div>
        ))}
      </div>

      <div className="about-license-note">
        <p>
          {strings.about_license_text ||
            'YumeShelf is free and open-source software under the MIT License.'}
        </p>
      </div>
    </div>
  );
};
