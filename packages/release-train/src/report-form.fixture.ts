// Generated packages for the tests of the two forms of an API report. All names are made up. The new form comes from
// api-report itself (`packageReport`), which reads the files that `writePackage` writes. The old form comes from
// `oldReport`, because no repository keeps two versions of the tool. The golden files of fixtures/api-report come from the
// two real versions, 0.5.40 and 0.7.3, and the tests hold `oldReport` to them.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { byCode } from "@mark1russell7/api-report";
import fc from "fast-check";

/** The files of a generated package. The first two are the entries. The next two are chunks with one stem. The last one is a namespace. */
export const FILES = { index: "dist/index.d.mts", svg: "dist/svg.d.mts", one: "dist/core-AbCd12_3.d.mts", two: "dist/core-ZyXw98-7.d.mts", tools: "dist/tools.d.mts" } as const;
type FileId = keyof typeof FILES;
const ENTRIES = { index: ".", svg: "./svg" } as const;
type EntryId = keyof typeof ENTRIES;

/** One declaration of a generated package. */
export interface Declared {
  readonly name: string;
  readonly file: FileId;
  readonly shape: "function" | "interface" | "const" | "type" | "overload";
  readonly value: number;
  /** True when the file has the number in hexadecimal digits. */
  readonly hex: boolean;
  /** True when the declaration names a type of the first chunk by its path. */
  readonly chunkRef: boolean;
}

/** One name that an entry exports from a different file. */
export interface Shared {
  readonly entry: EntryId;
  readonly alias: string | null;
  readonly typeOnly: boolean;
}

/** One ambient declaration of a file. */
export interface Ambient {
  readonly file: FileId;
  readonly module: string | null;
  readonly member: string;
}

/** A generated package. */
export interface Generated {
  readonly declared: readonly Declared[];
  /** The exports of each declaration of a chunk, by its name. */
  readonly shared: Readonly<Record<string, readonly Shared[]>>;
  readonly ambient: readonly Ambient[];
  /** The entries that export the namespace `tools`. */
  readonly spaces: readonly EntryId[];
  /** The entries that export a name of a different package. */
  readonly external: readonly EntryId[];
}

const specifier = (file: FileId): string => `./${FILES[file].slice("dist/".length).replace(".d.mts", ".mjs")}`;

/** This function gives the statements of a declaration. `chunk` writes the path of the first chunk, and `hex` permits hexadecimal digits. */
function statements(d: Declared, chunk: string, hex: boolean): string[] {
  const value = d.hex && hex ? `0x${d.value.toString(16)}` : String(d.value);
  const type = d.chunkRef ? `${value} | import("${chunk}").Seed` : `${value} | "0x1f"`;
  if (d.shape === "function") return [`declare function ${d.name}(input: ${type}): void;`];
  if (d.shape === "interface") return [`interface ${d.name} {\n  readonly value: ${type};\n}`];
  if (d.shape === "const") return [`declare const ${d.name}: ${type};`];
  if (d.shape === "type") return [`type ${d.name} = ${type};`];
  return [`declare function ${d.name}(input: string): string;`, `declare function ${d.name}(input: ${type}): number;`];
}

const ambientLabel = (a: Ambient): string => (a.module === null ? "declare global" : `declare module "${a.module}"`);
const ambientText = (a: Ambient): string => `${ambientLabel(a)} {\n  interface ${a.member} {}\n}`;

const homeEntry = (file: FileId): EntryId | null => (file === "index" || file === "svg" ? file : null);
const ofFile = (g: Generated, file: FileId): Declared[] => g.declared.filter((d) => d.file === file);

/** This function gives the text of one declaration file. */
function fileText(g: Generated, file: FileId): string {
  const lines: string[] = [];
  const entry = homeEntry(file);
  const own = ofFile(g, file);
  for (const d of own) lines.push(...statements(d, specifier("one"), true));
  if (file === "one") lines.push("interface Seed {}");
  for (const a of g.ambient) if (a.file === file) lines.push(ambientText(a));
  if (entry !== null) {
    // Each entry reads each chunk, so it reaches the ambient declarations of each one
    for (const other of ["one", "two", "tools"] as const) lines.push(`import "${specifier(other)}";`);
    for (const d of g.declared) {
      if (homeEntry(d.file) !== null || d.file === "tools") continue;
      for (const s of g.shared[d.name] ?? []) {
        if (s.entry === entry) lines.push(`export ${s.typeOnly ? "type " : ""}{ ${d.name}${s.alias === null ? "" : ` as ${s.alias}`} } from "${specifier(d.file)}";`);
      }
    }
    if (g.spaces.includes(entry)) lines.push(`export * as tools from "${specifier("tools")}";`);
    if (g.external.includes(entry)) lines.push(`export { parse } from "a-parser";`);
  }
  lines.push(`export { ${[...own.map((d) => d.name), ...(file === "one" ? ["Seed"] : [])].join(", ")} };`);
  return `${lines.join("\n")}\n`;
}

/** This function writes the package.json file and the declaration files of a generated package. */
export function writePackage(dir: string, g: Generated): void {
  const manifest = {
    name: "@ex/generated",
    version: "0.1.0",
    exports: { ".": { types: `./${FILES.index}`, default: "./dist/index.mjs" }, "./svg": { types: `./${FILES.svg}`, default: "./dist/svg.mjs" } },
    bin: { generated: "./dist/cli.mjs" },
  };
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  put("package.json", JSON.stringify(manifest));
  for (const id of Object.keys(FILES) as FileId[]) put(FILES[id], fileText(g, id));
}

/** This function gives the report of a generated package in the form of api-report 0.5.40. */
export function oldReport(g: Generated): string {
  // Chunks of one stem sort by their text with no hash. The second one has the number 2.
  const plain = (id: FileId): string => fileText(g, id).replace(/-[A-Za-z0-9_-]{8}(?=\.(?:d\.)?[cm]?[jt]s\b)/g, "");
  const chunks = (["one", "two"] as const).toSorted((a, b) => byCode(plain(a), plain(b)) || byCode(FILES[a], FILES[b]));
  const labelOf = (id: FileId): string => {
    const at = chunks.indexOf(id as "one" | "two");
    return at === -1 ? FILES[id] : `dist/core.chunk${at === 0 ? "" : at + 1}.d.mts`;
  };
  const chunkPath = `./${labelOf("one").slice("dist/".length).replace(".d.mts", ".mjs")}`;
  const declarations = new Map<string, string>();
  const add = (d: Declared): string => {
    const key = `${labelOf(d.file)}#${d.name}`;
    declarations.set(key, statements(d, chunkPath, true).join("\n"));
    return key;
  };
  const lines = [
    "# The public API of @ex/generated",
    "#",
    "# The names of each entry of the exports field, and the declaration of each name, without comments",
    "# and private members. The command `api-report check` compares this file with the built .d.ts files.",
    "# To accept a change of the API, start the build, then `api-report update`, and review the diff.",
  ];
  for (const [entry, subpath] of Object.entries(ENTRIES) as [EntryId, string][]) {
    lines.push("", `## ${subpath} (${FILES[entry]}): names`, "");
    const names: { name: string; lines: () => string[] }[] = [];
    for (const d of g.declared) {
      if (d.file === entry) names.push({ name: d.name, lines: () => [`${d.name}: ${add(d)}`] });
      else if (d.file === "one" || d.file === "two") {
        for (const s of g.shared[d.name] ?? []) {
          if (s.entry === entry) names.push({ name: s.alias ?? d.name, lines: () => [`${s.typeOnly ? "type " : ""}${s.alias ?? d.name}: ${add(d)}`] });
        }
      }
    }
    if (g.spaces.includes(entry)) {
      const members = ofFile(g, "tools").toSorted((a, b) => byCode(a.name, b.name));
      names.push({ name: "tools", lines: () => [`tools: ${FILES.tools}#* (namespace)`, ...members.map((d) => `tools.${d.name}: ${add(d)}`)] });
    }
    if (g.external.includes(entry)) names.push({ name: "parse", lines: () => ["parse: a-parser#parse (external)"] });
    for (const item of names.sort((a, b) => byCode(a.name, b.name))) lines.push(...item.lines());
    const ambient = new Map<string, string[]>();
    for (const a of g.ambient) {
      if (homeEntry(a.file) !== null && a.file !== entry) continue;
      const key = `${labelOf(a.file)}#${ambientLabel(a)}`;
      ambient.set(key, [...(ambient.get(key) ?? []), ambientText(a)]);
    }
    for (const [key, texts] of ambient) declarations.set(key, texts.join("\n"));
    for (const key of [...ambient.keys()].sort(byCode)) lines.push(`ambient: ${key}`);
  }
  lines.push("", "## bin: 1 commands", "", "generated: ./dist/cli.mjs", "", "## Declarations");
  for (const key of [...declarations.keys()].sort(byCode)) lines.push("", `### ${key}`, declarations.get(key) ?? "");
  return `${lines.join("\n")}\n`;
}

const NAMES = ["Alpha", "Beta", "Gamma", "Delta", "alpha", "beta", "gamma", "grid"] as const;
const entryId = fc.constantFrom<EntryId>("index", "svg");

/** This arbitrary gives packages of up to 8 declarations in entries, chunks and a namespace. */
export const generated: fc.Arbitrary<Generated> = fc
  .record({
    declared: fc.uniqueArray(
      fc.record({
        name: fc.constantFrom(...NAMES),
        file: fc.constantFrom<FileId>("index", "svg", "one", "two", "tools"),
        shape: fc.constantFrom<Declared["shape"]>("function", "interface", "const", "type", "overload"),
        value: fc.nat({ max: 0x7fffffff }),
        hex: fc.boolean(),
        chunkRef: fc.boolean(),
      }),
      { selector: (d) => d.name, minLength: 1 },
    ),
    shares: fc.array(fc.record({ entry: entryId, alias: fc.option(fc.constantFrom("renamedOne", "zeta", "Aaa")), typeOnly: fc.boolean() }), { minLength: 8, maxLength: 16 }),
    ambient: fc.array(fc.record({ file: fc.constantFrom<FileId>("index", "svg", "one", "two", "tools"), module: fc.option(fc.constantFrom("a-parser", "a b", "#own")), member: fc.constantFrom("Window", "Theme", "Extra") }), { maxLength: 5 }),
    spaces: fc.uniqueArray(entryId),
    external: fc.uniqueArray(entryId),
  })
  .map(({ declared, shares, ambient, spaces, external }) => {
    // One entry exports a name one time, so a second share of the same name goes
    const used = new Set(declared.flatMap((d) => (homeEntry(d.file) === null ? [] : [`${d.file} ${d.name}`])));
    const shared: Record<string, Shared[]> = {};
    for (const [at, s] of shares.entries()) {
      const d = declared[at % declared.length];
      if (d === undefined || (d.file !== "one" && d.file !== "two")) continue;
      const id = `${s.entry} ${s.alias ?? d.name}`;
      if (used.has(id)) continue;
      used.add(id);
      (shared[d.name] ??= []).push(s);
    }
    return { declared, shared, ambient, spaces, external };
  });

/** The package of the golden files `report-form.old.txt` and `report-form.new.txt`. It has each difference of the two forms. */
export const SAMPLE: Generated = {
  declared: [
    { name: "Alpha", file: "index", shape: "interface", value: 154857853, hex: true, chunkRef: true },
    { name: "alpha", file: "svg", shape: "overload", value: 3, hex: false, chunkRef: false },
    { name: "Beta", file: "one", shape: "type", value: 31, hex: true, chunkRef: false },
    { name: "Gamma", file: "two", shape: "const", value: 255, hex: true, chunkRef: true },
    { name: "grid", file: "tools", shape: "function", value: 4096, hex: true, chunkRef: false },
  ],
  shared: { Beta: [{ entry: "svg", alias: "zeta", typeOnly: false }, { entry: "index", alias: null, typeOnly: true }], Gamma: [{ entry: "index", alias: "renamedOne", typeOnly: false }] },
  ambient: [
    { file: "one", module: null, member: "Window" },
    { file: "two", module: null, member: "Theme" },
    { file: "index", module: null, member: "Theme" },
    { file: "svg", module: "a b", member: "Extra" },
    { file: "tools", module: "#own", member: "Extra" },
  ],
  spaces: ["index", "svg"],
  external: ["index"],
};
