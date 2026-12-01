import {optionsFor, splitBatches, type DialectInput, type Statement} from './index';
import {findStatementAtOffset} from './statementAt';
import {scanToken} from './tokenizer';

/** Uses the same cursor and batch boundaries as Run statement. */
export function getStatementNavigation(
    sql: string,
    cursorOffset: number,
    dialect?: DialectInput,
): {statement: Statement; nextOffset?: number} | undefined {
    const statements = splitBatches(sql, dialect);
    const statement = findStatementAtOffset(statements, cursorOffset);
    if (!statement) return undefined;

    const next = statements[statements.indexOf(statement) + 1];
    if (!next) return {statement};

    // The range starts at the first non-whitespace character, which can be a
    // comment. Scan with the dialect's lexer so a quoted token stays intact.
    const options = optionsFor(dialect);
    const state = {delimiter: ';', lineLeading: false};
    for (let offset = next.range.start; offset < next.range.end;) {
        const token = scanToken(sql, offset, options, state);
        if (!token) break;
        if (token.kind === 'data' || token.kind === 'string') {
            return {statement, nextOffset: offset};
        }
        offset += token.length;
    }
    return {statement};
}
