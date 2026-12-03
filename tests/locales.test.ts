import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL_ID, getModel } from '@/engine/model/catalog';
import { DEFAULT_UI_LOCALE, UI_LOCALES } from '@/shared/locales';
import { PLAMO_OFFICIAL_LINKS, PROJECT_LINKS } from '@/shared/plamo-license';
import { formatByteSize } from '@/ui/format';

interface MessageEntry {
  message: string;
  description?: string;
  placeholders?: Record<string, { content: string }>;
}

type Messages = Record<string, MessageEntry>;

function readMessages(locale: string): Messages {
  const url = new URL(`../public/_locales/${locale}/messages.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as Messages;
}

/**
 * Every catalog Chrome will be handed. Read from the directory rather than from a list, so a
 * new `public/_locales/<lang>` shows up here whether or not anyone remembered to register it.
 */
function catalogNames(): string[] {
  return readdirSync(new URL('../public/_locales', import.meta.url), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function usedMessageKeys(): Set<string> {
  const keys = new Set<string>();
  const files = readdirSync(new URL('../src', import.meta.url), {
    recursive: true,
    encoding: 'utf8',
  });

  for (const file of files) {
    if (!/\.(ts|svelte)$/.test(file)) continue;
    const source = readFileSync(
      new URL(`../src/${file.replaceAll('\\', '/')}`, import.meta.url),
      'utf8',
    );
    for (const match of source.matchAll(/\bt\(\s*'([A-Za-z0-9_]+)'/g)) {
      if (match[1]) keys.add(match[1]);
    }
  }

  return keys;
}

function placeholderNames(entry: MessageEntry | undefined): string[] {
  return Object.keys(entry?.placeholders ?? {}).sort();
}

function messageTokens(message: string): string[] {
  return [...message.matchAll(/\$([A-Za-z0-9_]+)\$/g)]
    .map((match) => match[1]?.toLowerCase())
    .filter((name): name is string => name !== undefined);
}

const catalogs = catalogNames();
const en = readMessages(DEFAULT_UI_LOCALE);

describe('locale catalogs', () => {
  it('registers every catalog directory in UI_LOCALES, and no others', () => {
    expect(catalogs).toEqual([...UI_LOCALES].sort());
  });

  it.each(catalogs)('%s defines the same non-empty keys as English', (locale) => {
    const messages = readMessages(locale);
    expect(Object.keys(messages).sort()).toEqual(Object.keys(en).sort());

    for (const [key, entry] of Object.entries(messages)) {
      expect(entry.message.trim(), `${locale} ${key}`).not.toBe('');
    }
  });

  it.each(catalogs)('%s uses the same placeholders as English', (locale) => {
    const messages = readMessages(locale);
    for (const key of Object.keys(en)) {
      expect(placeholderNames(messages[key]), `${locale} ${key}`).toEqual(
        placeholderNames(en[key]),
      );
    }
  });

  /**
   * Chrome refuses to install the whole extension when a message interpolates a `$NAME$`
   * that the entry does not declare: `Failed to load extension … Variable $LANGUAGES$ used
   * but not defined`. Nothing in the unit suite noticed, because the pages are rendered from
   * the JSON rather than by Chrome, so one missing `placeholders` block made every installed
   * build fail to load at all. Every token in the text must be declared, and every declared
   * placeholder must be used.
   */
  it.each(catalogs)('%s declares every placeholder its message interpolates', (locale) => {
    const messages = readMessages(locale);
    for (const [key, entry] of Object.entries(messages)) {
      const used = messageTokens(entry.message);
      const declared = placeholderNames(entry).map((name) => name.toLowerCase());
      for (const name of used) {
        expect(declared, `${locale} ${key} uses $${name}$`).toContain(name);
      }
      for (const name of declared) {
        expect(used, `${locale} ${key} declares ${name}`).toContain(name);
      }
    }
  });

  /**
   * A catalog that copies a `$TOKEN$` from English into the text by hand, without the
   * `placeholders` block, is caught above. This catches the other half: an English sentence
   * that kept a token the translation dropped, which would show a raw `$COUNT$` to the reader.
   */
  it.each(catalogs)('%s keeps the placeholder tokens English uses', (locale) => {
    const messages = readMessages(locale);
    for (const key of Object.keys(en)) {
      const expected = [...new Set(messageTokens(en[key]?.message ?? ''))].sort();
      const actual = [...new Set(messageTokens(messages[key]?.message ?? ''))].sort();
      expect(actual, `${locale} ${key}`).toEqual(expected);
    }
  });

  it('defines every key used by the UI', () => {
    const used = usedMessageKeys();
    for (const locale of catalogs) {
      const messages = readMessages(locale);
      for (const key of used) {
        expect(messages, `${locale} ${key}`).toHaveProperty(key);
      }
    }
  });
});

describe('locale messages', () => {
  const ja = readMessages('ja');

  it('uses OCR-specific tier labels without translation-model parameter counts', () => {
    for (const locale of catalogs) {
      const messages = readMessages(locale);
      for (const [ocrKey, modelKey] of [
        ['ocrTierStandard', 'modelStandard'],
        ['ocrTierHigh', 'modelHigh'],
      ] as const) {
        const label = messages[ocrKey]?.message ?? '';
        expect(label, `${locale} ${ocrKey}`).not.toBe('');
        expect(label, `${locale} ${ocrKey}`).not.toBe(messages[modelKey]?.message);
        expect(label, `${locale} ${ocrKey}`).not.toMatch(/PLaMo|0[.,]8\s*B|\b2\s*B\b/iu);
      }
    }

    const manager = readFileSync(new URL('../src/ui/ModelManager.svelte', import.meta.url), 'utf8');
    expect(manager).toContain("tier === 'high' ? t('ocrTierHigh') : t('ocrTierStandard')");
    // One label in the tier summary, one in the download control, one in the delete control,
    // and one in each control's accessible name.
    expect(manager.match(/\{ocrLabel\(tier\)\}/gu)).toHaveLength(4);
  });

  it('uses the product names from the specification', () => {
    expect(en.extensionName?.message).toBe('Sakutto - Local AI translation');
    expect(ja.extensionName?.message).toBe('Sakutto - ローカルAI翻訳');
    expect(en.extensionShortName?.message).toBe('Sakutto');
    expect(ja.extensionShortName?.message).toBe('Sakutto');
  });

  /**
   * The name is also the store listing, and the store rejects a listing whose name is not the
   * manifest name. Every catalog therefore has to keep the brand word first and its own
   * product name short enough for a 75-character store title.
   */
  it.each(catalogs)('%s keeps a store-length name that starts with the brand', (locale) => {
    const messages = readMessages(locale);
    expect(messages.extensionName?.message.startsWith('Sakutto'), locale).toBe(true);
    expect(messages.extensionName?.message.length, locale).toBeLessThanOrEqual(75);
    expect(messages.extensionShortName?.message, locale).toBe('Sakutto');
  });

  it('keeps the store name and description inside the manifest limits', () => {
    for (const locale of catalogs) {
      const messages = readMessages(locale);
      expect(messages.extensionName?.message.length, locale).toBeLessThanOrEqual(75);
      expect(messages.extensionShortName?.message.length, locale).toBeLessThanOrEqual(12);
      expect(messages.extensionDescription?.message.length, locale).toBeLessThanOrEqual(132);
    }
    expect(en.extensionDescription?.message).not.toMatch(/\b(fast|fastest)\b/i);
    expect(en.privacyBody?.message).not.toMatch(/never leaves/i);
    expect(ja.privacyBody?.message).not.toContain('端末の外');
    expect(en.licenseModelNote?.message).not.toMatch(/on first use/i);
    expect(ja.licenseModelNote?.message).not.toContain('初回に');
  });

  /**
   * A Chrome built-in translation is only ever the page's real engine for a pair PLaMo
   * cannot translate. Copy that offers it as something a reader can get *while the model
   * loads*, or as a faster stand-in for a slow PC, describes a feature that is gone.
   */
  it('does not promise a built-in translation as a stand-in for a supported pair', () => {
    const standIn = [
      'onboardingUseNow',
      'onboardingWhileDownloading',
      'onboardingBridgeNote',
      'slowDeviceHint',
    ];
    const enStandIn =
      /before the model finishes|built-in translation stays visible|built-in translator is used while|may be faster/i;
    const jaStandIn =
      /モデルの完了を待たず|ダウンロード中も Chrome|準備中も Chrome|の方が速いことが/;

    for (const key of standIn) {
      expect(en[key]?.message, key).not.toMatch(enStandIn);
      expect(ja[key]?.message, key).not.toMatch(jaStandIn);
    }
  });

  it('states shared-folder benefits that the implementation can keep', () => {
    expect(ja.modelFolderBenefitsLead?.message).toBe('共有フォルダを使うと：');
    expect(ja.modelFolderBenefitShare?.message).toBe(
      '他のプロフィールや別の Chromium ブラウザでもダウンロードなしですぐ使える',
    );
    expect(ja.modelFolderBenefitSpace?.message).toBe('モデルは1つだけなので容量を節約（$SIZE$）');
    expect(ja.modelFolderBenefitKeep?.message).toBe(
      'ブラウザのデータを消してもファイルは残る。同じフォルダを選べば再ダウンロード不要',
    );
    expect(en.modelFolderBenefitKeep?.message).toMatch(/pick the same folder/i);
    expect(en.modelFolderPickerHint?.message).toBe(
      'After you press start, a folder dialog opens in Documents. Create or choose Documents/Sakutto, or choose the existing folder if another browser already has the models. Any folder you can write to also works.',
    );
    expect(ja.modelFolderPickerHint?.message).toBe(
      '「ライセンスに同意して開始」を押すと、フォルダ選択がドキュメントで開きます。「ドキュメント/Sakutto」を作成するか選んでください。別のブラウザにモデルが既にある場合は、その既存フォルダを選びます。書き込みできる別のフォルダでもかまいません。',
    );
    expect(en.onboardingStoreFolderHelp?.message).toBe(
      'For people who use Chrome, Edge, or another Chromium browser: one model copy is shared between them.',
    );
    expect(ja.onboardingStoreFolderHelp?.message).toBe(
      'Chrome や Edge など複数の Chromium ブラウザで使う人向けです。モデルは1つで済みます。',
    );
    expect(en.onboardingStoreFolder?.message).toBe('Use a shared model folder (Chromium browsers)');
    expect(ja.onboardingStoreFolder?.message).toBe('共有モデルフォルダを使う（Chromiumブラウザ）');
    expect(en.onboardingStoreBrowser?.message).toBe('Save in this browser');
    expect(ja.onboardingStoreBrowser?.message).toBe('このブラウザ内に保存する');
    expect(en.modelStorageLegend?.message).toBe('Where to save the model');
    expect(ja.modelStorageLegend?.message).toBe('モデルの保存先');
    expect(en.modelStorageFolder?.message).toBe('Shared folder');
    expect(ja.modelStorageFolder?.message).toBe('共有フォルダ');
    expect(en.modelStorageBrowser?.message).toBe('In this browser');
    expect(ja.modelStorageBrowser?.message).toBe('このブラウザ内');
    expect(en.modelStorageCopyFolder?.message).toBe('Copy from shared folder');
    expect(ja.modelStorageCopyFolder?.message).toBe('共有フォルダからコピー');
    expect(en.storageOptionRecommended?.message).toBe('Recommended');
    expect(ja.storageOptionRecommended?.message).toBe('おすすめ');
    expect(en.modelStorageFirefoxCopyHint?.message).toMatch(/copies the models into Firefox/i);
    expect(en.modelStorageFirefoxCopyHint?.message).toContain('Upload');
    expect(ja.modelStorageFirefoxCopyHint?.message).toContain('Firefox 内にコピー');
    expect(ja.modelStorageFirefoxCopyHint?.message).toContain('アップロード');
    expect(en.modelStorageFirefoxImport?.message).toBe('Import from shared folder');
    expect(ja.modelStorageFirefoxImport?.message).toBe('共有フォルダから取り込む');
    expect(en.modelStorageFirefoxImportHint?.message).toMatch(/without downloading again/i);
    expect(ja.modelStorageFirefoxImportHint?.message).toContain('再ダウンロード');
    expect(en.modelStorageMoveFailed?.message).toMatch(/browser copy was kept/i);
    expect(ja.modelStorageMoveFailed?.message).toContain('ブラウザ内のコピーは残しています');
    for (const key of ['modelImportHeading', 'modelImportChoose', 'modelExportMissing']) {
      expect(en).not.toHaveProperty(key);
      expect(ja).not.toHaveProperty(key);
    }
    expect(en).not.toHaveProperty('modelFolderLocationHint');
    expect(ja).not.toHaveProperty('modelFolderLocationHint');
    for (const locale of catalogs) {
      const messages = readMessages(locale);
      const recommendedText =
        /recommended|おすすめ|empfohlen|recomendad[ao]|recommandé|disarankan|consigliat[ao]|권장|рекомендуется|แนะนำ|khuyên dùng|khuyến nghị|推荐|建議/i;
      for (const key of [
        'onboardingStoreFolder',
        'onboardingStoreBrowser',
        'modelStorageFolder',
        'modelStorageCopyFolder',
      ]) {
        expect(messages[key]?.message, `${locale} ${key}`).not.toMatch(recommendedText);
      }
      expect(messages.storageOptionRecommended?.message, locale).toBeTruthy();
      expect(messages.modelStorageFirefoxCopyHint?.message, locale).toBeTruthy();
      expect(messages.modelStorageFirefoxImport?.message, locale).toBeTruthy();
      expect(messages.modelStorageFirefoxImportHint?.message, locale).toBeTruthy();
    }
    expect(en.modelFolderPickerHint?.message).toContain('Documents/Sakutto');
    expect(ja.modelFolderPickerHint?.message).toContain('ドキュメント/Sakutto');
    expect(en.modelFolderPickerHint?.message).not.toContain('Documents\\Sakutto');
    expect(ja.modelFolderPickerHint?.message).not.toContain('ドキュメント\\Sakutto');
    expect(en.modelFolderPickerHint?.message).not.toMatch(/select Documents itself/i);
    expect(en).not.toHaveProperty('modelFolderOfferHide');
    expect(ja).not.toHaveProperty('modelFolderOfferHide');
    expect(en).not.toHaveProperty('modelFolderOfferLead');
    expect(ja).not.toHaveProperty('modelFolderOfferLead');
    expect(en).not.toHaveProperty('modelFolderOfferLater');
    expect(ja).not.toHaveProperty('modelFolderOfferLater');
    expect(en).not.toHaveProperty('modelFolderOfferOpenSettings');
    expect(ja).not.toHaveProperty('modelFolderOfferOpenSettings');
    expect(en).not.toHaveProperty('modelFolderOfferMove');
    expect(ja).not.toHaveProperty('modelFolderOfferMove');
    expect(en).not.toHaveProperty('modelFolderOfferMoving');
    expect(ja).not.toHaveProperty('modelFolderOfferMoving');
    expect(ja.modelFolderPermissionGrant?.message).toBe('フォルダへのアクセスを許可');
    expect(en.modelFolderPermissionGrant?.message).toBe('Allow folder access');
    expect(ja.modelFolderPermissionPresent?.message).toBe(
      'モデルはフォルダにあります。許可するとすぐ使えます。',
    );
    expect(en.modelFolderPermissionPresent?.message).toBe(
      'The model is already in the folder. Allow access to use it.',
    );
    expect(ja.modelFolderPermissionPage?.message).toContain('サイトアクセス時は常に許可');
    expect(ja.modelFolderPermissionPage?.message).toContain('アクセスするたびに確認する');
    expect(en.modelFolderPermissionPage?.message).toContain('Ask every time I access');
    expect(en.modelFolderEnableTabBody?.message).toContain('Ask every time I access');
    expect(ja.modelFolderEnableTabBody?.message).toContain('アクセスするたびに確認する');
    expect(ja.modelFolderEnableTabHint?.message).toContain('この時間を許可する');
    expect(en.modelFolderPersistentHint?.message).toMatch(/no extra clicks/i);
    expect(en.modelFolderPersistentHint?.message).toMatch(/when the browser asks/i);
    expect(en.modelFolderPersistentHint?.message).not.toMatch(
      /After you choose a shared folder in Settings/i,
    );
    expect(ja.modelFolderPersistentHint?.message).not.toContain('設定で共有フォルダを選んだあと');
    expect(ja.modelFolderPersistentHint?.message).not.toMatch(/必ず|二度と|毎回クリック/);
    expect(ja.modelFolderPersistentHint?.message).not.toContain('出ないこともあります');
    expect(en.modelFolderPersistentHint?.message).not.toMatch(/may help|may not appear/i);
    expect(en.modelFolderPersistentHint?.message).toContain('サイトアクセス時は常に許可');
    expect(en.modelFolderPersistentHint?.message).toContain('アクセスするたびに確認する');
    expect(en.modelFolderPersistentHint?.message).not.toContain('Japanese Edge: 「常に許可」');
    expect(ja.modelFolderPersistentHint?.message).toContain('サイトアクセス時は常に許可');
    expect(ja.modelFolderPersistentHint?.message).toContain('アクセスするたびに確認する');
    expect(ja.modelFolderPersistentHint?.message).not.toContain('「常に許可」（Edge）');
    for (const locale of catalogs) {
      const messages = readMessages(locale);
      const hint = messages.modelFolderPersistentHint?.message;
      const clarification =
        locale === 'ja' ? '名前と違って次から確認されません' : 'despite the name, no later prompts';
      const equivalence =
        locale === 'ja'
          ? 'Chromeの「サイトアクセス時は常に許可」にあたる項目で'
          : 'equivalent to Chrome’s “Allow on every visit”';
      for (const key of [
        'modelFolderPermissionPage',
        'modelFolderPersistentHint',
        'modelFolderEnableTabBody',
      ] as const) {
        expect(messages[key]?.message, `${locale} ${key}`).toContain(equivalence);
        expect(messages[key]?.message, `${locale} ${key}`).toContain(clarification);
      }
      expect(hint, locale).toContain('アクセスするたびに確認する');
      if (locale !== 'ja') expect(hint, locale).toContain('Ask every time I access');
      expect(hint, locale).not.toMatch(/Edge[^\n]*「常に許可」/);
      expect(hint, locale).not.toContain('「常に許可」（Edge）');
      expect(hint, locale).not.toMatch(/After you choose a shared folder in Settings/i);
      expect(readMessages(locale).modelFolderEnableTabBody?.message, locale).toContain(
        'アクセスするたびに確認する',
      );
    }
    for (const locale of catalogs) {
      expect(readMessages(locale).modelFolderBenefitSpace?.message, locale).toContain('$SIZE$');
      expect(readMessages(locale).modelFolderBenefitSpace?.message, locale).not.toMatch(
        /573|1\.81/,
      );
    }
  });

  it('translates every modelStorage key away from the English fallback', () => {
    const storageKeys = Object.keys(en).filter((key) => key.startsWith('modelStorage'));
    expect(storageKeys.length).toBeGreaterThanOrEqual(14);
    for (const locale of catalogs) {
      if (locale === DEFAULT_UI_LOCALE) continue;
      const messages = readMessages(locale);
      for (const key of [...storageKeys, 'modelFolderPersistentHint', 'storageOptionRecommended']) {
        expect(messages[key]?.message, `${locale} ${key}`).not.toBe(en[key]?.message);
      }
    }
  });

  it('keeps Firefox-facing copy free of Chrome-only claims', () => {
    const firefoxKeys = [
      'paceHelpFirefox',
      'privacyDestinationsFirefox',
      'onboardingBridgeNoteFirefox',
      'shortcutHelpFirefox',
    ];
    for (const key of firefoxKeys) {
      expect(en[key]?.message, key).not.toMatch(/Chrome/i);
      expect(ja[key]?.message, key).not.toMatch(/Chrome|Google/);
    }
  });

  it('localizes the unset-shortcut notice in every catalog', () => {
    for (const locale of catalogs) {
      const messages = readMessages(locale);
      expect(messages.shortcutUnsetNotice?.message, locale).toBeTruthy();
      expect(messages.shortcutOpenSettings?.message, locale).toBeTruthy();
      expect(messages, locale).not.toHaveProperty('shortcutFallbackNote');
      expect(messages, locale).not.toHaveProperty('shortcutFallbackKey');
    }
    expect(ja.shortcutUnsetNotice?.message).toBe('ショートカットが未設定です');
    expect(ja.shortcutOpenSettings?.message).toBe('ショートカットを設定');
  });

  it('describes the button as an agreement and uses the pinned model size', () => {
    // The consent sentence binds to the button rather than a vague "starting means…". Both
    // locales name the same control, so the sentence has to quote the label verbatim.
    for (const [locale, messages] of [
      ['en', en],
      ['ja', ja],
    ] as const) {
      const start = messages.onboardingStart?.message ?? '';
      const consent = messages.onboardingConsentSentence?.message ?? '';
      const notice = messages.onboardingStartNotice?.message ?? '';
      expect(consent, locale).toContain(start);
      expect(consent, locale).toContain('PLaMo Community License');
      expect(notice, locale).toContain(start);
    }
    expect(en.onboardingStart?.message).toBe('Agree to the license and start');
    expect(ja.onboardingStart?.message).toBe('ライセンスに同意して開始');
    expect(en).not.toHaveProperty('consentCheckbox');
    expect(ja).not.toHaveProperty('consentCheckbox');

    expect(en.onboardingHttpError?.message).toContain('HTTP');
    expect(ja.onboardingHttpError?.message).toContain('HTTP');
  });

  /**
   * The model size and its byte count are facts from the catalog. A translation that restates
   * the size by hand drifts the moment the default model changes, so each catalog carries the
   * same number the English one builds. The unit is matched loosely: a translation writes it as
   * `MB`, `Mo` or `МБ`, and every one of those is the same fact.
   */
  it.each(catalogs)('%s states the pinned model size', (locale) => {
    const label = formatByteSize(getModel(DEFAULT_MODEL_ID).size);
    const number = label.replace(/\s*[A-Za-zА-Яа-я]+\s*$/u, '');
    expect(number, locale).not.toBe('');
    expect(readMessages(locale).onboardingModelNote?.message, locale).toContain(number);
  });

  /**
   * A reviewer read the age line as the extension vouching for parental consent. The line
   * states the requirement only; the build never claims to verify age or contact a guardian,
   * and it no longer says "this extension does not check your age" either, because the
   * requirement itself is what the reader needs.
   */
  it('states the age requirement without claiming to verify it', () => {
    expect(ja.onboardingAgeNotice?.message).toBe(
      '18歳未満など、単独で契約できる年齢に達していない場合は、親権者等の同意が必要です。',
    );
    for (const messages of [en, ja]) {
      const copy = messages.onboardingAgeNotice?.message ?? '';
      expect(copy).toMatch(/guardian|親権者/);
      expect(copy).not.toMatch(/does not check your age|年齢の確認や保護者への確認は行いません/);
    }
    // Nothing in any locale claims a guardian was asked or an age was checked.
    for (const locale of catalogs) {
      for (const entry of Object.values(readMessages(locale))) {
        expect(entry.message, locale).not.toMatch(/guardian verified|保護者の同意を確認しました/);
        expect(entry.message, locale).not.toMatch(/guardian:\s*true/);
      }
    }
  });

  it('does not describe the whole agreement as Article 2', () => {
    for (const messages of [en, ja]) {
      expect(messages.onboardingStartNotice?.message).not.toMatch(
        /（第2条）に同意|Article 2\)\.?$/,
      );
      expect(messages.onboardingStartNotice?.message).not.toMatch(/License（第2条）/);
    }
    expect(en.onboardingStartNotice?.message).not.toContain('License (Article 2)');
  });

  /**
   * Article 3 of the PLaMo Community License is the only source for the commercial summary.
   * The three-part rewrite has to keep the registration form, the revenue cap, and the need
   * for a separate license when the conditions stop being met.
   */
  it('summarizes the commercial conditions from Article 3 in three parts', () => {
    for (const messages of [en, ja]) {
      expect(messages.onboardingPersonalHeading?.message).toMatch(/Personal|個人/);
      expect(messages.onboardingPersonalBody?.message).toMatch(/registration|登録/);
      expect(messages.onboardingPersonalBody?.message).toMatch(
        /no .*registration|なし|不要|not needed|needs no/i,
      );

      expect(messages.onboardingCommercialHeading2?.message).toMatch(/Work|commercial|仕事|商業/i);
      expect(messages.onboardingCommercialBody?.message).toMatch(
        /(inside|within) a company|organi[sz]ation|企業内|組織/i,
      );
      expect(messages.onboardingCommercialRegistration?.message).toMatch(/PFN/);
      expect(messages.onboardingCommercialRevenue?.message).toMatch(/1 billion|10億/);

      expect(messages.onboardingCommercialUnmetHeading?.message).toMatch(/not met|満たさない/);
      expect(messages.onboardingCommercialUnmetBody?.message).toMatch(
        /separate license|別途ライセンス|commercial license|商業用ライセンス/,
      );

      // The heading names the terms of use, not just "commercial use".
      expect(messages.onboardingCommercialHeading?.message).toMatch(/terms|利用条件/i);
    }
  });

  /**
   * Every catalog has to keep the two facts a reader needs before agreeing: that commercial use
   * has conditions, and where PFN's registration form is. A translation that softens either one
   * would be a licence summary that misstates the licence.
   *
   * The revenue cap is checked as "the number one is still there" rather than by matching a
   * word. Every language spells the unit differently (`billion`, `Milliarde`, `億`, `tỷ`,
   * `억`, `พันล้าน`), and a regex listing them rejects correct translations instead of
   * protecting the fact. What matters is that the cap was not dropped or rounded away.
   */
  it.each(catalogs)('%s keeps PFN, the revenue cap, and the registration link', (locale) => {
    const messages = readMessages(locale);
    expect(messages.onboardingCommercialRegistration?.message, locale).toMatch(/PFN/);
    expect(messages.onboardingCommercialRevenue?.message, locale).toMatch(/\b1\b|\b10\b/u);
    expect(messages.plamoRegistrationLink?.message, locale).toContain('PFN');
    expect(messages.unofficialNotice?.message, locale).toMatch(/Preferred Networks/);
    expect(messages.unofficialNotice?.message, locale).toContain('PLaMo');
  });

  /**
   * The terms are stated once, in the three-part panel, on both pages that show them. A
   * fourth prose summary of the same conditions was the wall of text this change removes.
   */
  it('does not repeat a fourth prose summary of the commercial terms', () => {
    expect(en).not.toHaveProperty('licensesCommercialNote');
    expect(ja).not.toHaveProperty('licensesCommercialNote');
    expect(en).not.toHaveProperty('onboardingCommercialConditions');
    expect(ja).not.toHaveProperty('onboardingCommercialConditions');
  });

  it('keeps the first screen to the official Japanese license and the registration form', () => {
    const onboarding = readFileSync(
      new URL('../src/entrypoints/onboarding/App.svelte', import.meta.url),
      'utf8',
    );
    // Featured links: the official Japanese text and PFN's form.
    expect(onboarding).toContain('officialLinks.licenseJa');
    expect(onboarding).toContain('officialLinks.registration');
    // The rest are folded into a details block so the first screen is not a wall of links.
    expect(onboarding).toContain('onboardingOtherLicenses');
    expect(onboarding).toMatch(/<details[\s\S]*officialLinks\.licenseEn[\s\S]*<\/details>/u);
  });

  /**
   * The extra links must point at pages the bundled license text already names, so the notice
   * cannot drift into citing a form or page that PFN does not publish.
   */
  it('only links to pages named in the bundled license', () => {
    const bundled = ['ja', 'en']
      .map((locale) =>
        readFileSync(
          new URL(`../licenses/PLaMo-Community-License-${locale}.txt`, import.meta.url),
          'utf8',
        ),
      )
      .join('\n');

    expect(bundled).toContain(PLAMO_OFFICIAL_LINKS.registration);
    expect(bundled).toContain(PLAMO_OFFICIAL_LINKS.licenseJa);
    expect(bundled).toContain(PLAMO_OFFICIAL_LINKS.licenseEn);
  });

  /**
   * The privacy policy and the source repository are the extension's own pages, so both
   * screens that already link outward point at the same two URLs. The policy has to live in
   * this repository: upstream's page does not describe what this fork does, and this
   * repository cannot edit it.
   */
  it('links the privacy policy and the source from both pages', () => {
    for (const file of [
      '../src/entrypoints/onboarding/App.svelte',
      '../src/entrypoints/options/App.svelte',
    ]) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source, file).toContain('PROJECT_LINKS');
      expect(source, file).toContain('projectLinks.privacy');
      expect(source, file).toContain('projectLinks.source');
    }
    expect(en.privacyPolicyLink?.message).toBeTruthy();
    expect(ja.sourceCodeLink?.message).toBeTruthy();
    expect(PROJECT_LINKS.privacy.startsWith(`${PROJECT_LINKS.source}/`)).toBe(true);
    expect(PROJECT_LINKS.source).toMatch(/^https:\/\/github\.com\//);
  });

  it('offers the registration form next to the consent control', () => {
    for (const file of [
      '../src/entrypoints/onboarding/App.svelte',
      '../src/entrypoints/options/App.svelte',
    ]) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source, file).toContain('PLAMO_OFFICIAL_LINKS');
      expect(source, file).toContain('officialLinks.registration');
    }
  });

  /**
   * The typed box is a side-by-side comparison, so its copy has to describe two panes and
   * stay in Sakutto's voice. A heading that reads the same in any translation product, or a
   * promise of extra furniture this build does not have, is the thing to catch.
   */
  it('describes the typed box as a comparison in its own words', () => {
    expect(en.typedSourceLanguageLabel?.message).toBe('Translate from');
    expect(ja.typedSourceLanguageLabel?.message).toBe('訳元の言語');
    for (const messages of [en, ja]) {
      expect(messages.typedDetectSource?.message).toBeTruthy();
      expect(messages.typedResultEmpty?.message).not.toMatch(/^The translation appears here\.$/);
    }
    // Nothing promises a document importer or a dictionary. The PDF reader and its OCR
    // flow are real features, so their labels are excluded from the check: what must not
    // appear is copy for a document converter this build does not have (Word, PowerPoint,
    // a dictionary).
    const scannedPdfKeys = new Set([
      'ocrModelsDescription',
      'onboardingOcrNote',
      'ocrDownloadRequired',
      'ocrDownloadInline',
      'ocrDownloadProgress',
      'ocrDownloadFailed',
      'onboardingOcrDownloading',
    ]);
    for (const locale of catalogs) {
      for (const [key, entry] of Object.entries(readMessages(locale))) {
        if (key.toLowerCase().includes('pdf') || scannedPdfKeys.has(key)) continue;
        expect(entry.message, `${locale} ${key}`).not.toMatch(
          /\bPDF\b|Word file|PowerPoint|辞書/iu,
        );
      }
    }
  });

  it('writes Latin letters and digits in UI messages at half width', () => {
    for (const locale of catalogs) {
      for (const [key, entry] of Object.entries(readMessages(locale))) {
        expect(entry.message, `${locale} ${key}`).not.toMatch(/[Ａ-Ｚａ-ｚ０-９]/u);
      }
    }
  });

  /**
   * A missing OCR bundle is actionable in the page and the popup, not only in Settings. The
   * prompt therefore states the need without telling the reader where to go, and carries a
   * button with the selected tier's size plus a percent-only progress line.
   */
  it('shows an inline OCR download prompt with half-width placeholders', () => {
    expect(ja.ocrDownloadRequired?.message).toBe(
      'スキャンしたPDFや画像の文字を認識するには、OCRモデルが必要です。',
    );
    expect(ja.ocrDownloadInline?.message).toBe('OCRモデルをダウンロード（約$SIZE$）');
    expect(ja.ocrDownloadProgress?.message).toBe('OCRモデルをダウンロード中：$PERCENT$%');
    for (const locale of catalogs) {
      const messages = readMessages(locale);
      for (const key of ['ocrDownloadRequired', 'ocrDownloadInline', 'ocrDownloadProgress']) {
        expect(messages[key]?.message, `${locale} ${key}`).not.toMatch(
          /設定で|設定内|in Settings/i,
        );
      }
      expect(messages.ocrDownloadInline?.message, locale).toContain('$SIZE$');
      expect(messages.ocrDownloadProgress?.message, locale).toContain('$PERCENT$');
      expect(messages.ocrDownloadFailed?.message, locale).toBeTruthy();
    }
    for (const locale of ['ja', 'zh_CN', 'zh_TW']) {
      expect(readMessages(locale).ocrDownloadRequired?.message, locale).toContain('PDF');
      expect(readMessages(locale).ocrDownloadRequired?.message, locale).not.toContain('PDFs');
    }
  });

  /**
   * Reinstalling with PLaMo already on disk leaves only the OCR bundle to fetch. Its line must
   * name the purpose and size of that extra download and carry its own percent progress, while
   * the PLaMo line says the translation model is already there.
   */
  it('labels the two onboarding downloads separately', () => {
    expect(ja.onboardingPlamoReady?.message).toBe('翻訳モデル（PLaMo）：取得済み');
    expect(ja.onboardingOcrDownloading?.message).toBe(
      'OCRモデル（スキャンPDF・画像用、約$SIZE$）をダウンロードしています（$PERCENT$%）',
    );
    expect(ja.onboardingOcrReady?.message).toBe('OCRモデル：取得済み');

    for (const locale of catalogs) {
      const messages = readMessages(locale);
      for (const key of [
        'onboardingPlamoReady',
        'onboardingOcrDownloading',
        'onboardingOcrReady',
      ]) {
        expect(messages[key]?.message, `${locale} ${key}`).toBeTruthy();
      }
      expect(messages.onboardingOcrDownloading?.message, locale).toContain('$SIZE$');
      expect(messages.onboardingOcrDownloading?.message, locale).toContain('$PERCENT$');
      expect(messages.onboardingPlamoReady?.message, locale).not.toBe(
        messages.onboardingOcrReady?.message,
      );
    }

    for (const locale of ['ja', 'zh_CN', 'zh_TW']) {
      expect(readMessages(locale).onboardingOcrDownloading?.message, locale).toContain('PDF');
      expect(readMessages(locale).onboardingOcrDownloading?.message, locale).not.toContain('PDFs');
    }

    // Both lines are rendered in the download panel, so an already-stored PLaMo cannot hide
    // the OCR transfer behind a single combined progress sentence.
    const onboarding = readFileSync(
      new URL('../src/entrypoints/onboarding/App.svelte', import.meta.url),
      'utf8',
    );
    expect(onboarding).toContain('{setupLines.plamo}');
    expect(onboarding).toContain('{setupLines.ocr}');
  });

  it('has no copy left for a try control during the download', () => {
    // The control is not rendered at all until the model is ready, so its label is gone
    // from both locales rather than sitting unused.
    expect(en).not.toHaveProperty('onboardingTryNow');
    expect(ja).not.toHaveProperty('onboardingTryNow');
  });

  it('has no xBodyDone key left after switching X post translation to the transient pill', () => {
    expect(en).not.toHaveProperty('xBodyDone');
    expect(ja).not.toHaveProperty('xBodyDone');
  });
});
