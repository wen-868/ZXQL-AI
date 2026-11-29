// scripts/eval/lib.d.ts - type declarations for lib.cjs
export declare const CATEGORIES: string[];
export declare const DEFAULT_THRESHOLDS: any;
export declare function loadJsonl(filePath: string): any[];
export declare function validateCase(c: any, filePath: string): any;
export declare function loadDataset(dir: string): any[];
export declare function isFailClosedBad(result: any): boolean;
export declare function evaluateCase(c: any, candidateFn: (c: any) => any): any;
export declare function aggregate(results: any[]): any;
export declare function decidePromotion(agg: any, thresholds?: any): { promote: boolean; reasons: string[]; thresholds: any };
export declare function decideRollback(agg: any, thresholds?: any): { rollback: boolean; reasons: string[]; thresholds: any };
export declare function toCsv(results: any[]): string;
export declare function writeReport(outDir: string, report: any): { jsonPath: string; csvPath: string; mdPath: string };
