import { defineCollection, reference } from "astro:content";
import type { CollectionConfig } from "astro/content/config";
import { file, glob } from "astro/loaders";
import { type ZodType, z } from "astro/zod";

type PostData = {
	title: string;
	published: Date;
	updated?: Date;
	draft: boolean;
	description: string;
	image: string;
	tags: string[];
	category: string | null;
	lang: string;
	pinned: boolean;
	author: string;
	sourceLink: string;
	licenseName: string;
	licenseUrl: string;
	comment: boolean;
	password: string;
	passwordHint: string;
	series: string;
	seriesOrder?: number;
	prevTitle: string;
	prevSlug: string;
	nextTitle: string;
	nextSlug: string;
};

type DynamicData = {
	published: Date;
	pinned: boolean;
	location: string;
};

type PlanData = {
	date: Date;
	title: string;
};

type ProjectLink = {
	label: string;
	icon: string;
	value: string;
};

type ProjectData = {
	name: string;
	pages: Record<string, { collection: "posts"; id: string }[]>;
	published?: Date;
	draft: boolean;
	order?: number;
	description: string;
	image: string;
	tags: string[];
	techStack: string[];
	link: ProjectLink[];
	status: string;
	lang: string;
};

type ColumnItem = {
	title: string;
	post?: { collection: "posts"; id: string };
	note: string;
	practice: string;
};

type ColumnSection = {
	title: string;
	items: ColumnItem[];
};

type ColumnPart = ColumnSection & { sections: ColumnSection[] };

type ColumnData = {
	name: string;
	description: string;
	image: string;
	published?: Date;
	draft: boolean;
	order?: number;
	tags: string[];
	status: string;
	lang: string;
	parts: ColumnPart[];
};

type ContentCollection<T> = CollectionConfig<
	ZodType<T>,
	ReturnType<typeof glob | typeof file>
>;

const postsCollection: ContentCollection<PostData> = defineCollection({
	loader: glob({ pattern: "**/*.{md,mdx}", base: "./src/content/posts" }),
	schema: z.object({
		title: z.string(),
		published: z.date(),
		updated: z.date().optional(),
		draft: z.boolean().optional().default(false),
		description: z.string().optional().default(""),
		image: z.string().optional().default(""),
		tags: z.array(z.string()).optional().default([]),
		category: z.string().optional().nullable().default(""),
		lang: z.string().optional().default(""),
		pinned: z.boolean().optional().default(false),
		author: z.string().optional().default(""),
		sourceLink: z.string().optional().default(""),
		licenseName: z.string().optional().default(""),
		licenseUrl: z.string().optional().default(""),
		comment: z.boolean().optional().default(true),
		password: z.string().optional().default(""),
		passwordHint: z.string().optional().default(""),
		series: z.string().optional().default(""),
		seriesOrder: z.number().optional(),

		/* For internal use */
		prevTitle: z.string().default(""),
		prevSlug: z.string().default(""),
		nextTitle: z.string().default(""),
		nextSlug: z.string().default(""),
	}),
});

const planCollection: ContentCollection<PlanData> = defineCollection({
	loader: glob({ pattern: "**/*.md", base: "./src/content/plan" }),
	schema: z.object({
		date: z.date(),
		title: z.string().optional().default(""),
	}),
});

const specCollection: ContentCollection<Record<string, never>> =
	defineCollection({
		loader: glob({ pattern: "**/*.{md,mdx}", base: "./src/content/spec" }),
		schema: z.object({}),
	});

const dynamicCollection: ContentCollection<DynamicData> = defineCollection({
	loader: glob({ pattern: "**/*.md", base: "./src/content/dynamic" }),
	schema: z.object({
		published: z.date(),
		pinned: z.boolean().optional().default(false),
		location: z.string().optional().default(""),
	}),
});

const projectsCollection: ContentCollection<ProjectData> = defineCollection({
	loader: file("./src/config/projectsConfig.yaml"),
	schema: z.object({
		name: z.string(),
		pages: z.record(z.string(), z.array(reference("posts"))).default({}),
		published: z.coerce.date().optional(),
		draft: z.boolean().optional().default(false),
		order: z.number().optional(),
		description: z.string().optional().default(""),
		image: z.string().optional().default(""),
		tags: z.array(z.string()).optional().default([]),
		techStack: z.array(z.string()).default([]),
		link: z
			.array(
				z.object({
					label: z.string(),
					icon: z.string().optional().default(""),
					value: z.string(),
				}),
			)
			.optional()
			.default([]),
		status: z.string().optional().default(""),
		lang: z.string().optional().default(""),
	}),
});

const columnSectionSchema = z.object({
	title: z.string(),
	items: z
		.array(
			z.object({
				title: z.string(),
				post: reference("posts").optional(),
				note: z.string().optional().default(""),
				practice: z.string().optional().default(""),
			}),
		)
		.default([]),
});

const columnsCollection: ContentCollection<ColumnData> = defineCollection({
	loader: file("./src/config/columnsConfig.yaml"),
	schema: z.object({
		name: z.string(),
		description: z.string().optional().default(""),
		image: z.string().optional().default(""),
		published: z.coerce.date().optional(),
		draft: z.boolean().optional().default(false),
		order: z.number().optional(),
		tags: z.array(z.string()).optional().default([]),
		status: z.string().optional().default(""),
		lang: z.string().optional().default(""),
		parts: z
			.array(
				columnSectionSchema.extend({
					sections: z.array(columnSectionSchema).default([]),
				}),
			)
			.default([]),
	}),
});

export const collections: {
	dynamic: typeof dynamicCollection;
	posts: typeof postsCollection;
	spec: typeof specCollection;
	projects: typeof projectsCollection;
	columns: typeof columnsCollection;
	plan: typeof planCollection;
} = {
	dynamic: dynamicCollection,
	posts: postsCollection,
	spec: specCollection,
	projects: projectsCollection,
	columns: columnsCollection,
	plan: planCollection,
};
