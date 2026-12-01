import { type CollectionEntry, getEntry } from "astro:content";
import I18nKey from "@/i18n/i18nKey";
import { i18n } from "@/i18n/translation";
import { formatDateToYYYYMMDD } from "./date-utils";
import { getPostUrlBySlug } from "./url-utils";

export type ColumnStatusMeta = {
	label: string;
	icon: string;
	className: string;
	coverClassName: string;
	known: boolean;
};

const COLUMN_STATUS_META: Record<
	string,
	{ key: I18nKey; icon: string; className: string; coverClassName: string }
> = {
	planning: {
		key: I18nKey.columnStatusPlanning,
		icon: "material-symbols:schedule",
		className:
			"bg-neutral-200/80 text-neutral-600 dark:bg-neutral-700/60 dark:text-neutral-300",
		coverClassName: "bg-neutral-500/85 text-white dark:bg-neutral-600/85",
	},
	updating: {
		key: I18nKey.columnStatusUpdating,
		icon: "material-symbols:autorenew",
		className: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
		coverClassName: "bg-amber-500/90 text-white dark:bg-amber-600/90",
	},
	completed: {
		key: I18nKey.columnStatusCompleted,
		icon: "material-symbols:check-circle-outline",
		className: "bg-green-500/15 text-green-600 dark:text-green-400",
		coverClassName: "bg-green-600/90 text-white dark:bg-green-700/90",
	},
};

export const COLUMN_STATUS_KEYS: string[] = Object.keys(COLUMN_STATUS_META);

const NEUTRAL_STATUS_CLASS =
	"bg-neutral-200 dark:bg-neutral-700 text-neutral-600 dark:text-neutral-300";
const NEUTRAL_COVER_CLASS =
	"bg-neutral-500/85 text-white dark:bg-neutral-600/85";

export function getColumnStatusMeta(status: string): ColumnStatusMeta {
	if (!status) {
		return {
			label: "",
			icon: "",
			className: NEUTRAL_STATUS_CLASS,
			coverClassName: NEUTRAL_COVER_CLASS,
			known: false,
		};
	}
	const meta = COLUMN_STATUS_META[status];
	if (!meta) {
		return {
			label: status,
			icon: "",
			className: NEUTRAL_STATUS_CLASS,
			coverClassName: NEUTRAL_COVER_CLASS,
			known: false,
		};
	}
	return {
		label: i18n(meta.key),
		icon: meta.icon,
		className: meta.className,
		coverClassName: meta.coverClassName,
		known: true,
	};
}

export type ResolvedColumnItem = {
	index: number;
	title: string;
	note: string;
	practice: string;
	href: string;
	date: string;
	published: boolean;
};

type ResolvedColumnSection = {
	title: string;
	items: ResolvedColumnItem[];
	publishedCount: number;
	totalCount: number;
};

export type ResolvedColumnPart = ResolvedColumnSection & {
	sections: ResolvedColumnSection[];
};

export type ResolvedColumnOutline = {
	parts: ResolvedColumnPart[];
	publishedCount: number;
	totalCount: number;
};

/**
 * 解析专栏目录：校验关联文章引用、计算总篇数与已发布篇数，并为每篇生成连续序号。
 */
export async function resolveColumnOutline(
	entry: CollectionEntry<"columns">,
): Promise<ResolvedColumnOutline> {
	let cursor = 0;
	let publishedCount = 0;

	async function resolveSection(part: CollectionEntry<"columns">["data"]["parts"][number]["sections"][number]) {
		const items: ResolvedColumnItem[] = [];
		let partPublished = 0;

		for (const item of part.items ?? []) {
			cursor += 1;
			let href = "";
			let date = "";
			let published = false;

			if (item.post) {
				const post = await getEntry(item.post);
				if (!post) {
					throw new Error(
						`专栏 ${entry.id} 的「${part.title}」引用了不存在的文章：${item.post.id}`,
					);
				}
				if (!(import.meta.env.PROD && post.data.draft)) {
					href = getPostUrlBySlug(post.id);
					date = formatDateToYYYYMMDD(post.data.published);
					published = true;
					partPublished += 1;
					publishedCount += 1;
				}
			}

			items.push({
				index: cursor,
				title: item.title,
				note: item.note,
				practice: item.practice,
				href,
				date,
				published,
			});
		}

		return {
			title: part.title,
			items,
			publishedCount: partPublished,
			totalCount: items.length,
		};
	}

	const parts: ResolvedColumnPart[] = [];
	for (const part of entry.data.parts) {
		const resolved = await resolveSection(part);
		const sections: ResolvedColumnSection[] = [];
		for (const section of part.sections ?? []) {
			const child = await resolveSection(section);
			resolved.totalCount += child.totalCount;
			resolved.publishedCount += child.publishedCount;
			sections.push(child);
		}
		parts.push({ ...resolved, sections });
	}

	return {
		parts,
		publishedCount,
		totalCount: cursor,
	};
}

/**
 * 判断专栏是否包含指定文章（按文章 slug/id 匹配）。
 */
export function columnContainsPost(
	entry: CollectionEntry<"columns">,
	postId: string,
): boolean {
	return entry.data.parts.some((part) =>
		[part, ...(part.sections ?? [])].some((section) =>
			section.items?.some((item) => item.post?.id === postId),
		),
	);
}
