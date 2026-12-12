/*
 * search_code without Zoekt: the subset of Zoekt's query syntax that git grep can answer, on the indexed commit.
 * Same contract as the Zoekt path (`path:line:text` hits), but in path order instead of relevance.
 */

/** Zoekt `lang:` names → pathspec globs. Unknown names are refused instead of silently matching everything. */
const LANGS: Record<string, string[]> = {
	go: ['*.go'],
	typescript: ['*.ts', '*.tsx', '*.mts', '*.cts'],
	ts: ['*.ts', '*.tsx', '*.mts', '*.cts'],
	tsx: ['*.tsx'],
	javascript: ['*.js', '*.jsx', '*.mjs', '*.cjs'],
	js: ['*.js', '*.jsx', '*.mjs', '*.cjs'],
	jsx: ['*.jsx'],
	python: ['*.py', '*.pyi'],
	java: ['*.java'],
	kotlin: ['*.kt', '*.kts'],
	rust: ['*.rs'],
	ruby: ['*.rb'],
	php: ['*.php'],
	'c#': ['*.cs'],
	csharp: ['*.cs'],
	c: ['*.c', '*.h'],
	'c++': ['*.cpp', '*.cc', '*.cxx', '*.hpp', '*.hh', '*.h'],
	cpp: ['*.cpp', '*.cc', '*.cxx', '*.hpp', '*.hh', '*.h'],
	swift: ['*.swift'],
	dart: ['*.dart'],
	scala: ['*.scala'],
	elixir: ['*.ex', '*.exs'],
	sql: ['*.sql'],
	shell: ['*.sh', '*.bash', '*.zsh'],
	bash: ['*.sh', '*.bash'],
	yaml: ['*.yml', '*.yaml'],
	json: ['*.json'],
	markdown: ['*.md', '*.mdx'],
	html: ['*.html', '*.htm'],
	css: ['*.css'],
	scss: ['*.scss'],
	vue: ['*.vue'],
	svelte: ['*.svelte'],
	prisma: ['*.prisma'],
	graphql: ['*.graphql', '*.gql'],
	dockerfile: ['Dockerfile', '*.dockerfile'],
};

const FIELDS = new Set(['f', 'file', 'lang', 'case', 'r', 'repo', 'b', 'branch', 'c', 'content', 'regex', 'sym', 'type', 't', 'archived', 'fork', 'public']);

export type GitQuery = {
	/** Content regexes (PCRE); a file must match all of them, as in Zoekt. */
	patterns: string[];
	/** Path regexes (`f:`) a hit must match, all of them. */
	include: RegExp[];
	/** Path regexes (`-f:`) a hit must not match. */
	exclude: RegExp[];
	/** Pathspec globs from `lang:`, any of them. */
	langs: string[];
	ignoreCase: boolean;
};

export class QuerySyntaxError extends Error {}

/** Splits at whitespace outside "quotes"; a quoted atom keeps its spaces, `\"` is a literal quote. */
function atoms(query: string) {
	const out: string[] = [];
	let cur = '';
	let quoted = false;
	let any = false;
	for (let i = 0; i < query.length; i++) {
		const c = query[i]!;
		if (c === '\\' && i + 1 < query.length) {
			// Inside quotes \" is a quote; everything else stays escaped for the regex.
			cur += quoted && query[i + 1] === '"' ? '"' : c + query[i + 1];
			i++;
			any = true;
		} else if (c === '"') {
			quoted = !quoted;
			any = true;
		} else if (/\s/.test(c) && !quoted) {
			if (any) out.push(cur);
			cur = '';
			any = false;
		} else {
			cur += c;
			any = true;
		}
	}
	if (quoted) throw new QuerySyntaxError('aspas sem fechar');
	if (any) out.push(cur);
	return out;
}

/** Parses the Zoekt subset: regex atoms, "quoted atoms", f:/file:, -f:, lang:, case:, content:/regex:. r:/b: are no-ops (one repo, one branch). */
export function parseGitQuery(query: string): GitQuery {
	const parsed = { patterns: [] as string[], include: [] as string[], exclude: [] as string[], langs: [] as string[] };
	let caseMode = 'auto';
	for (const atom of atoms(query)) {
		// Only Zoekt's fields are fields: "http://x" or "a:b" stay plain regexes.
		const f = /^(-?)([a-z]+):(.*)$/s.exec(atom);
		const m = f && FIELDS.has(f[2]!) ? f : null;
		const [neg, field, value] = m ? [m[1] === '-', m[2]!, m[3]!] : [false, '', atom];
		if (m && !value) throw new QuerySyntaxError(`${field}: sem valor`);
		switch (field) {
			case 'f':
			case 'file':
				(neg ? parsed.exclude : parsed.include).push(value);
				break;
			case 'lang': {
				const globs = LANGS[value.toLowerCase()];
				if (!globs) throw new QuerySyntaxError(`lang:${value} não é suportado sem Zoekt; use f: com a extensão (ex.: f:\\.ts$)`);
				if (neg) throw new QuerySyntaxError('-lang: não é suportado sem Zoekt; use -f: com a extensão');
				parsed.langs.push(...globs);
				break;
			}
			case 'case':
				if (!['yes', 'no', 'auto'].includes(value)) throw new QuerySyntaxError('case: aceita yes, no ou auto');
				caseMode = value;
				break;
			case 'r':
			case 'repo':
			case 'b':
			case 'branch':
				// Each query already reads one repo at its indexed branch.
				break;
			case 'c':
			case 'content':
			case 'regex':
			case '':
				if (neg || (!m && atom.startsWith('-') && atom.length > 1))
					throw new QuerySyntaxError('negação de conteúdo não é suportada sem Zoekt; use -f: para excluir arquivos');
				if (!m && atom.toLowerCase() === 'or') throw new QuerySyntaxError('"or" não é suportado sem Zoekt; use alternância na regex: (a|b)');
				parsed.patterns.push(value);
				break;
			default:
				throw new QuerySyntaxError(`${field}: não é suportado sem Zoekt`);
		}
	}
	if (!parsed.patterns.length) throw new QuerySyntaxError('informe ao menos um padrão de conteúdo');

	// case:auto as in Zoekt: case-sensitive only when the query has an uppercase letter.
	const ignoreCase = caseMode === 'no' || (caseMode === 'auto' && !/[A-Z]/.test([...parsed.patterns, ...parsed.include, ...parsed.exclude].join('')));
	const regex = (re: string) => {
		try {
			return new RegExp(re, ignoreCase ? 'i' : '');
		} catch {
			throw new QuerySyntaxError(`regex de caminho inválida: ${re}`);
		}
	};
	return { patterns: parsed.patterns, include: parsed.include.map(regex), exclude: parsed.exclude.map(regex), langs: parsed.langs, ignoreCase };
}

export type Hit = { path: string; line: number; text: string };

/**
 * git grep on `sha`'s tree (object lookup, never the working dir). Reads the output as a stream and stops
 * as soon as `max` hits passed the path filters, so a broad query on a big repo doesn't buffer everything.
 * `timedOut`: the timeout cut the search; the hits found until then still come back.
 */
export async function gitSearch(root: string, sha: string, q: GitQuery, max: number, timeoutMs: number) {
	const args = ['git', 'grep', '-n', '-I', '-P', '--no-color', `--max-count=${max}`];
	if (q.ignoreCase) args.push('-i');
	if (q.patterns.length > 1) args.push('--all-match');
	for (const p of q.patterns) args.push('-e', p);
	args.push(sha, '--', ...q.langs.map((g) => `:(glob)**/${g}`));

	const proc = Bun.spawn(args, { cwd: root, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill();
	}, timeoutMs);
	const err = new Response(proc.stderr).text();

	const hits: Hit[] = [];
	const prefix = `${sha}:`;
	let stopped = false;
	const take = (line: string) => {
		// Grepping a tree prefixes every line with "<sha>:".
		const m = /^(.+?):(\d+):(.*)$/s.exec(line.startsWith(prefix) ? line.slice(prefix.length) : line);
		if (!m) return;
		const path = m[1]!;
		if (!q.include.every((re) => re.test(path)) || q.exclude.some((re) => re.test(path))) return;
		hits.push({ path, line: Number(m[2]), text: m[3]! });
	};
	const decoder = new TextDecoder();
	let buf = '';
	try {
		for await (const chunk of proc.stdout) {
			buf += decoder.decode(chunk, { stream: true });
			let nl: number;
			while ((nl = buf.indexOf('\n')) >= 0 && hits.length < max) {
				take(buf.slice(0, nl));
				buf = buf.slice(nl + 1);
			}
			if (hits.length >= max) {
				stopped = true;
				proc.kill();
				break;
			}
		}
		if (!stopped && buf && hits.length < max) take(buf);
	} finally {
		clearTimeout(timer);
	}
	const code = await proc.exited;
	const stderr = (await err).trim();
	// 1: no match. Killed by us (enough hits or timeout): what we have is the answer.
	if (!stopped && !timedOut && code !== 0 && code !== 1) throw new QuerySyntaxError(stderr.split('\n').at(-1) || `git grep saiu com ${code}`);
	return { hits, timedOut };
}
