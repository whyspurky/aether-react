import { invokeCmdStrict } from './client';
import type { Track } from '@store/types';

export interface ImportedTrack {
  title: string;
  artist?: string;
  album?: string;
  durationMs?: number;
  url?: string;
  line: number;
}

export interface ParsedImport {
  format: 'csv' | 'json' | 'm3u' | 'xspf' | 'txt';
  tracks: ImportedTrack[];
}

export interface ImportMatchResult {
  confidence: number;
  decision: 'accept' | 'review' | 'reject';
  track: Track;
}

export const importApi = {
  importParse: async (filename: string, content: string): Promise<ParsedImport> => {
    return await invokeCmdStrict<ParsedImport>('import_parse', { filename, content });
  },

  importMatchOne: async (entry: ImportedTrack): Promise<ImportMatchResult | null> => {
    return await invokeCmdStrict<ImportMatchResult | null>('import_match_one', { entry });
  },

  importMatchCandidates: async (entry: ImportedTrack): Promise<ImportMatchResult[]> => {
    return await invokeCmdStrict<ImportMatchResult[]>('import_match_candidates', { entry });
  },
};
