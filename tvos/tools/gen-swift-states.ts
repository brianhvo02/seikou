// SPDX-License-Identifier: LGPL-3.0-or-later
// Writes the Swift `Codable` twin of tvos/js/view-state.ts, and tvos/js/fixtures/view-states.ts, library-states.ts, title-states.ts
// and player-states.ts as the JSON the app's Swift tests read. With --check it writes nothing and exits 1 when a file on
// disk differs. It reads only the shapes the contract uses (interfaces, string-literal unions, unions told apart by a
// string-literal property, readonly arrays, `| null`, `Readonly<Record<string, T>>`, an imported string-literal union)
// and fails on anything else.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// The repository's TypeScript 7 has no compiler API; tools/devsite installs a 5.9 that does.
import type ts from '../../tools/devsite/node_modules/typescript/lib/typescript.js';
import { recordedLibraries } from '../js/fixtures/library-states';
import { recordedPlayers } from '../js/fixtures/player-states';
import { recordedTitles } from '../js/fixtures/title-states';
import { bareStates, sampleActions, sampleStates } from '../js/fixtures/view-states';

const root = fileURLToPath(new URL('../..', import.meta.url));
const contract = resolve(root, 'tvos/js/view-state.ts');
const output = resolve(root, 'tvos/app/Sources/Generated/ViewState.swift');
const samples = resolve(root, 'tvos/app/Tests/view-states.json');
const libraries = resolve(root, 'tvos/app/Tests/library-states.json');
const titles = resolve(root, 'tvos/app/Tests/title-states.json');
const players = resolve(root, 'tvos/app/Tests/player-states.json');

/** The compiler at its own path: resolving it by name would fall back to the root's TypeScript 7. */
function loadCompiler(): typeof ts {
  const home = resolve(root, 'tools/devsite/node_modules/typescript');
  if (!existsSync(home)) throw new Error('tools/devsite has no dependencies: run npm run devsite:install');
  return createRequire(import.meta.url)(home) as typeof ts;
}

const compiler = loadCompiler();
const { SyntaxKind } = compiler;

function parse(file: string): ts.SourceFile {
  return compiler.createSourceFile(file, readFileSync(file, 'utf8'), compiler.ScriptTarget.Latest, true);
}

function fail(node: ts.Node, why: string): never {
  const source = node.getSourceFile();
  const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  throw new Error(`${relative(root, source.fileName)}:${line}: ${why}: ${SyntaxKind[node.kind]} \`${node.getText()}\``);
}

const keywords = new Set(
  ('associatedtype class deinit enum extension fileprivate func import init inout internal let open operator private ' +
    'protocol public rethrows static struct subscript typealias var break case catch continue default defer do else ' +
    'fallthrough for guard if in repeat return switch throw try where while as false is nil super self Self throws true')
    .split(' '),
);

function identifier(name: string, node: ts.Node): string {
  if (!/^[A-Za-z_]\w*$/.test(name)) fail(node, `"${name}" is no Swift identifier`);
  return keywords.has(name) ? `\`${name}\`` : name;
}

const capital = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1);

/** One property: its name, its Swift type without `?`, and whether TypeScript allows null. */
interface Field {
  readonly name: string;
  readonly escaped: string;
  readonly type: string;
  readonly optional: boolean;
}

/** One member of a discriminated union. */
interface Case {
  readonly value: string;
  readonly escaped: string;
  readonly fields: readonly Field[];
}

const declarations: string[] = [];
const declared = new Set<string>();

function claim(name: string, node: ts.Node): void {
  if (declared.has(name)) fail(node, `two Swift types would be named ${name}`);
  declared.add(name);
}

/** The strings of a union of string literals (or of one literal), or null for any other type. */
function literals(type: ts.TypeNode): string[] | null {
  const members = compiler.isUnionTypeNode(type) ? type.types : [type];
  const values = members.map((m) => (compiler.isLiteralTypeNode(m) && compiler.isStringLiteral(m.literal) ? m.literal.text : null));
  return values.every((v) => v !== null) ? values : null;
}

function stringEnum(name: string, values: readonly string[], node: ts.Node): void {
  claim(name, node);
  const cases = values.map((v) => `    case ${identifier(v, node)}`);
  declarations.push([`enum ${name}: String, Codable {`, ...cases, '}'].join('\n'));
}

function struct(name: string, members: ts.NodeArray<ts.TypeElement>, node: ts.Node): void {
  claim(name, node);
  // The place is taken before the fields add the types written inside them, so those follow their owner.
  const at = declarations.push('') - 1;
  const lines = members.map((m) => field(m, name)).map((f) => `    let ${f.escaped}: ${f.type}${f.optional ? '?' : ''}`);
  declarations[at] = [`struct ${name}: Codable {`, ...lines, '}'].join('\n');
}

/** A property; `owner` prefixes the name of a type written in place. */
function field(member: ts.TypeElement, owner: string): Field {
  if (!compiler.isPropertySignature(member) || !member.type || member.questionToken || !compiler.isIdentifier(member.name)) {
    fail(member, 'only required, plainly named, typed properties are read');
  }
  const name = member.name.text;
  let type = member.type;
  let optional = false;
  if (compiler.isUnionTypeNode(type)) {
    const isNull = (t: ts.TypeNode): boolean => compiler.isLiteralTypeNode(t) && t.literal.kind === SyntaxKind.NullKeyword;
    const rest = type.types.filter((t) => !isNull(t));
    if (rest.length < type.types.length) {
      if (rest.length !== 1) fail(type, 'only one type is read beside null');
      type = rest[0]!;
      optional = true;
    }
  }
  return { name, escaped: identifier(name, member), type: swiftType(type, owner + capital(name)), optional };
}

/** The Swift name of a type; `inline` names one written in place. */
function swiftType(type: ts.TypeNode, inline: string): string {
  if (type.kind === SyntaxKind.StringKeyword) return 'String';
  if (type.kind === SyntaxKind.NumberKeyword) return 'Double';
  if (type.kind === SyntaxKind.BooleanKeyword) return 'Bool';
  if (compiler.isTypeOperatorNode(type) && type.operator === SyntaxKind.ReadonlyKeyword && compiler.isArrayTypeNode(type.type)) {
    // one of `letters` is a letter
    return `[${swiftType(type.type.elementType, inline.replace(/s$/, ''))}]`;
  }
  if (compiler.isTypeLiteralNode(type)) {
    struct(inline, type.members, type);
    return inline;
  }
  if (compiler.isTypeReferenceNode(type) && compiler.isIdentifier(type.typeName)) {
    const name = type.typeName.text;
    if (!type.typeArguments) return name;
    const record = type.typeArguments[0];
    if (name === 'Readonly' && record && compiler.isTypeReferenceNode(record) && record.typeName.getText() === 'Record') {
      const [key, value] = record.typeArguments ?? [];
      if (key?.kind === SyntaxKind.StringKeyword && value) return `[String: ${swiftType(value, inline)}]`;
    }
    fail(type, 'the only generic read is Readonly<Record<string, T>>');
  }
  const values = literals(type);
  if (values && compiler.isUnionTypeNode(type)) {
    stringEnum(inline, values, type);
    return inline;
  }
  return fail(type, 'unsupported type');
}

/** The value of a member's string-literal property, or null when it has none by that name. */
function tagOf(member: ts.TypeLiteralNode, key: string): string | null {
  const property = member.members.find((m) => compiler.isPropertySignature(m) && m.name.getText() === key);
  const values = property && compiler.isPropertySignature(property) && property.type ? literals(property.type) : null;
  return values?.length === 1 ? values[0]! : null;
}

function taggedEnum(name: string, union: ts.UnionTypeNode): void {
  claim(name, union);
  const members = union.types.map((t) => (compiler.isTypeLiteralNode(t) ? t : fail(t, 'a union member must be an object type')));
  const key = members[0]!.members.map((m) => m.name?.getText() ?? '').find((k) => tagOf(members[0]!, k) !== null);
  if (key === undefined) fail(union, 'no string-literal property tells the members apart');
  const at = declarations.push('') - 1;
  const cases: Case[] = members.map((member) => {
    const value = tagOf(member, key) ?? fail(member, `no string literal \`${key}\``);
    const fields = member.members
      .filter((m) => m.name?.getText() !== key)
      // a type written in place is named for its member (`TitleMain`), or for the union when that would say it twice
      .map((m) => field(m, m.name?.getText() === value ? name : capital(value)));
    return { value, escaped: identifier(value, member), fields };
  });
  if (new Set(cases.map((c) => c.value)).size !== cases.length) fail(union, 'two members have one tag');
  declarations[at] = renderEnum(name, identifier(key, union), cases, union);
}

function renderEnum(name: string, key: string, cases: readonly Case[], union: ts.UnionTypeNode): string {
  const recursive = cases.some((c) => c.fields.some((f) => f.type === name));
  const keys = [...new Set([key, ...cases.flatMap((c) => c.fields.map((f) => f.escaped))])];
  if (cases.some((c) => c.fields.some((f) => f.escaped === key))) fail(union, 'a field has the tag\'s name');
  const tag = key.replaceAll('`', '');
  const declare = cases.map((c) => {
    const values = c.fields.map((f) => `${f.escaped}: ${f.type}${f.optional ? '?' : ''}`).join(', ');
    return `    case ${c.escaped}${values ? `(${values})` : ''}`;
  });
  const decode = cases.flatMap((c) => {
    if (!c.fields.length) return [`        case "${c.value}":`, `            self = .${c.escaped}`];
    const values = c.fields.map(
      (f, i) =>
        `                ${f.escaped}: try values.${f.optional ? 'decodeIfPresent' : 'decode'}(${f.type}.self, forKey: .${f.escaped})` +
        (i < c.fields.length - 1 ? ',' : ''),
    );
    return [`        case "${c.value}":`, `            self = .${c.escaped}(`, ...values, '            )'];
  });
  const encode = cases.flatMap((c) => {
    const bound = c.fields.map((f) => f.escaped).join(', ');
    return [
      c.fields.length ? `        case let .${c.escaped}(${bound}):` : `        case .${c.escaped}:`,
      `            try values.encode("${c.value}", forKey: .${key})`,
      ...c.fields.map((f) => `            try values.encode(${f.escaped}, forKey: .${f.escaped})`),
    ];
  });
  return [
    `${recursive ? 'indirect ' : ''}enum ${name}: Codable {`,
    ...declare,
    '',
    '    private enum CodingKeys: String, CodingKey {',
    ...keys.map((k) => `        case ${k}`),
    '    }',
    '',
    '    init(from decoder: Decoder) throws {',
    '        let values = try decoder.container(keyedBy: CodingKeys.self)',
    `        let tag = try values.decode(String.self, forKey: .${key})`,
    '        switch tag {',
    ...decode,
    '        default:',
    `            throw DecodingError.dataCorruptedError(forKey: .${key}, in: values, debugDescription: "unknown ${tag}: \\(tag)")`,
    '        }',
    '    }',
    '',
    '    func encode(to encoder: Encoder) throws {',
    '        var values = encoder.container(keyedBy: CodingKeys.self)',
    '        switch self {',
    ...encode,
    '        }',
    '    }',
    '}',
  ].join('\n');
}

/** An imported name's declaration, which must be a string-literal union. */
function imported(statement: ts.ImportDeclaration): void {
  const clause = statement.importClause;
  const from = statement.moduleSpecifier;
  if (!clause?.isTypeOnly || clause.name || !clause.namedBindings || !compiler.isNamedImports(clause.namedBindings) || !compiler.isStringLiteral(from)) {
    fail(statement, 'only `import type { … }` is read');
  }
  const source = parse(resolve(dirname(statement.getSourceFile().fileName), `${from.text}.ts`));
  for (const element of clause.namedBindings.elements) {
    if (element.propertyName) fail(element, 'an import cannot be renamed');
    const alias = source.statements.find(
      (s): s is ts.TypeAliasDeclaration => compiler.isTypeAliasDeclaration(s) && s.name.text === element.name.text,
    );
    const values = alias && literals(alias.type);
    if (!alias || !values) fail(element, 'an imported type must be a string-literal union declared in that file');
    stringEnum(element.name.text, values, alias);
  }
}

function generate(): string {
  for (const statement of parse(contract).statements) {
    if (compiler.isImportDeclaration(statement)) {
      imported(statement);
    } else if (compiler.isInterfaceDeclaration(statement) && !statement.typeParameters && !statement.heritageClauses) {
      struct(statement.name.text, statement.members, statement);
    } else if (compiler.isTypeAliasDeclaration(statement) && !statement.typeParameters) {
      const values = literals(statement.type);
      if (values) stringEnum(statement.name.text, values, statement);
      else if (compiler.isUnionTypeNode(statement.type)) taggedEnum(statement.name.text, statement.type);
      else fail(statement, 'unsupported type alias');
    } else {
      fail(statement, 'unsupported declaration');
    }
  }
  const header = [
    '// SPDX-License-Identifier: LGPL-3.0-or-later',
    '// Generated from tvos/js/view-state.ts by `npm run tvos:states`. Do not edit by hand.',
  ].join('\n');
  return `${[header, ...declarations].join('\n\n')}\n`;
}

/** What the tool writes: the Swift types, and the samples the Swift tests hold them to. */
const written: readonly (readonly [path: string, text: string])[] = [
  [output, generate()],
  [samples, `${JSON.stringify({ states: [...Object.values(sampleStates), ...Object.values(bareStates)], actions: Object.values(sampleActions) }, null, 2)}\n`],
  [libraries, `${JSON.stringify(await recordedLibraries(), null, 1)}\n`],
  [titles, `${JSON.stringify(await recordedTitles(), null, 1)}\n`],
  [players, `${JSON.stringify(await recordedPlayers(), null, 1)}\n`],
];
for (const [path, text] of written) {
  if (!process.argv.includes('--check')) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  } else if (!existsSync(path) || readFileSync(path, 'utf8') !== text) {
    console.error(`${relative(root, path)} is stale: run npm run tvos:states`);
    process.exitCode = 1;
  }
}
