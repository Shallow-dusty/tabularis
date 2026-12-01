import {describe, expect, it} from 'vitest';
import en from '@/i18n/locales/en.json';
import shortcutDefs from '@/config/shortcuts.json';
import {RUN_STATEMENT_AND_NEXT_SHORTCUT} from '@/utils/keybindings';

const locales = import.meta.glob<typeof en>('@/i18n/locales/*.json', {
    eager: true,
    import: 'default',
});

describe('Run statement and move to next translations', () => {
    it('shares the command label with the shortcut in all 13 catalogs', () => {
        expect(shortcutDefs.find(({id}) => id === RUN_STATEMENT_AND_NEXT_SHORTCUT)?.i18nKey).toBe(
            'editor.runStatementAndNext',
        );
        expect(Object.keys(locales)).toHaveLength(13);
    });

    it.each(Object.entries(locales))('has a nonempty editor label in %s', (_path, locale) => {
        expect(locale.editor.runStatementAndNext?.trim()).toMatch(/\S/);
    });
});
