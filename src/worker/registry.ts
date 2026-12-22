import { DurableObject } from "cloudflare:workers";
import type { Project } from "../shared/protocol.ts";

interface Row extends Record<string, SqlStorageValue> {
	id: string;
	name: string;
	key: string;
	origins: string;
}

function toProject(row: Row): Project {
	return { ...row, origins: JSON.parse(row.origins) as Array<string> };
}

/** The list of projects. There is one instance, named "main". */
export class Registry extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS projects (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				key TEXT NOT NULL UNIQUE,
				origins TEXT NOT NULL,
				created_at INTEGER NOT NULL
			)
		`);
	}

	list(): Array<Project> {
		return this.ctx.storage.sql
			.exec<Row>("SELECT id, name, key, origins FROM projects ORDER BY created_at")
			.toArray()
			.map(toProject);
	}

	byKey(key: string): Project | null {
		const [row] = this.ctx.storage.sql
			.exec<Row>("SELECT id, name, key, origins FROM projects WHERE key = ?", key)
			.toArray();
		return row ? toProject(row) : null;
	}

	byId(id: string): Project | null {
		const [row] = this.ctx.storage.sql
			.exec<Row>("SELECT id, name, key, origins FROM projects WHERE id = ?", id)
			.toArray();
		return row ? toProject(row) : null;
	}

	create(name: string, origins: Array<string>, fixedKey?: string): Project {
		const existing = fixedKey ? this.byKey(fixedKey) : null;
		if (existing && origins.every((origin) => existing.origins.includes(origin))) {
			return existing;
		}
		if (existing) {
			const merged = [...new Set([...existing.origins, ...origins])];
			return this.update(existing.id, existing.name, merged) ?? existing;
		}
		const project: Project = {
			id: crypto.randomUUID(),
			name,
			key: fixedKey ?? `pk_${crypto.randomUUID().replaceAll("-", "")}`,
			origins,
		};
		this.ctx.storage.sql.exec(
			"INSERT INTO projects (id, name, key, origins, created_at) VALUES (?, ?, ?, ?, ?)",
			project.id,
			project.name,
			project.key,
			JSON.stringify(project.origins),
			Date.now(),
		);
		return project;
	}

	update(id: string, name: string, origins: Array<string>): Project | null {
		this.ctx.storage.sql.exec(
			"UPDATE projects SET name = ?, origins = ? WHERE id = ?",
			name,
			JSON.stringify(origins),
			id,
		);
		return this.byId(id);
	}
}
