import * as fs from 'node:fs/promises';
import { isPlainObject, isSafeRecordKey } from './object-guards';

export function escapeIniValue(value: unknown): string {
    return String(value ?? '')
        .replace(/\0/g, '')
        .replace(/[\r\n]+/g, ' ')
        .trim();
}

export function parseInstallerContract(
    text: string | null | undefined
): Record<string, Record<string, string>> {
    const sections: Record<string, Record<string, string>> = Object.create(null);
    let currentSection: string | null = null;
    const lines = String(text ?? '').replace(/\0/g, '').split(/\r?\n|\r/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith(';') || line.startsWith('#')) {
            continue;
        }
        const sectionMatch = /^\[(.*)\]$/.exec(line);
        if (sectionMatch) {
            const candidateSection = sectionMatch[1].trim();
            if (!isSafeRecordKey(candidateSection) || /[\[\]]/.test(candidateSection)) {
                currentSection = null;
                continue;
            }
            currentSection = candidateSection;
            if (!Object.hasOwn(sections, currentSection)) {
                sections[currentSection] = Object.create(null);
            }
            continue;
        }
        const separatorIndex = line.indexOf('=');
        if (!currentSection || separatorIndex <= 0) {
            continue;
        }
        const key = line.slice(0, separatorIndex).trim();
        if (!isSafeRecordKey(key) || /[\[\]]/.test(key) || key.startsWith(';') || key.startsWith('#')) {
            continue;
        }
        const value = line.slice(separatorIndex + 1).trim();
        sections[currentSection][key] = value;
    }
    return sections;
}

export function serializeInstallerContract(
    sections: Record<string, Record<string, unknown>>
): string {
    const chunks: string[] = [];
    for (const [sectionName, sectionValues] of Object.entries(sections || {})) {
        const safeSection = sectionName.replace(/[\r\n\0[\]]/g, '').trim();
        if (!isSafeRecordKey(safeSection) || !isPlainObject(sectionValues)) continue;
        chunks.push(`[${safeSection}]`);
        for (const [key, value] of Object.entries(sectionValues)) {
            const safeKey = key
                .replace(/[\r\n\0=[\]]/g, '')
                .replace(/^[\s;#]+/, '')
                .trim();
            if (!isSafeRecordKey(safeKey)) continue;
            chunks.push(`${safeKey}=${escapeIniValue(value)}`);
        }
        chunks.push('');
    }
    return `${chunks.join('\n').trim()}\n`;
}

export async function readInstallerContract(
    filePath: string
): Promise<Record<string, Record<string, string>>> {
    const rawText = await fs.readFile(filePath, 'utf8');
    return parseInstallerContract(rawText);
}

export async function writeInstallerContract(
    filePath: string,
    sections: Record<string, Record<string, unknown>>
): Promise<void> {
    const output = serializeInstallerContract(sections);
    await fs.writeFile(filePath, output, 'utf8');
}
