import type { ExternalSource } from "@factory/core";
import type { Queryable } from "@factory/db";
import type { PrReader } from "@factory/github";
import { githubLink, type SourceLink } from "@factory/sources/link";

export type SourceLinks = { readonly [S in ExternalSource]: SourceLink<S> | null };

export const sourceLinks = (db: Queryable, github: PrReader | null): SourceLinks => ({ github: github ? githubLink(github, db) : null, linear: null });
