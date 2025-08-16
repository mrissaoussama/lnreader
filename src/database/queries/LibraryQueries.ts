import { LibraryFilter } from '@screens/library/constants/constants';
import { LibraryNovelInfo, NovelInfo } from '../types';
import {
  getAllAsync,
  getAllSync,
  getFirstAsync,
  getFirstSync,
  runAsync,
} from '../utils/helpers';
import { MatchingRule } from '@utils/libraryMatching';

// Normalize title for database comparison
const normalizeForDb = (title: string): string => {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')
    .trim();
};

/**
 * Finds matching novels of the passed titles using the rule provided, can exclude by plugin and path.
 * Handles both main titles and alternative titles with proper sanitization
 */
export const findLibraryMatchesAsync = async (
  searchTitle: string,
  searchTitleAlternatives: string[] = [],
  rule: MatchingRule = 'normalized-contains',
  excludePluginId?: string,
  excludePath?: string,
): Promise<
  Array<{
    id: number;
    name: string;
    author?: string;
    pluginId: string;
    path: string;
    cover?: string;
    status?: string;
    chaptersDownloaded: number;
    chaptersUnread: number;
    totalChapters: number;
    alternativeTitles?: string[];
    matchType: 'title';
  }>
> => {
  const allSearchTitles = [searchTitle, ...searchTitleAlternatives];
  const preparedTitles = allSearchTitles.map(title => {
    const lowerTitle = title.toLowerCase();
    if (rule.includes('normalized')) {
      return normalizeForDb(lowerTitle);
    }
    return lowerTitle;
  });
  if (preparedTitles.length === 0) {
    return [];
  }

  const getDbColumnExpr = (col: string) => {
    if (rule.includes('normalized')) {
      return `REPLACE(REPLACE(LOWER(${col}), ' ', ''), '-', '')`;
    }
    return `LOWER(${col})`;
  };

  // Create LIKE conditions for each search title
  const likeConditions = preparedTitles.map(() => {
    const dbNameCol = getDbColumnExpr('n.name');
    const dbAltTitleCol = getDbColumnExpr('at.title');

    let mainTitleCondition: string;
    let altTitleCondition: string;

    switch (rule) {
      case 'exact':
      case 'normalized-exact':
        mainTitleCondition = `${dbNameCol} = ?`;
        altTitleCondition = `EXISTS (
          SELECT 1 FROM AlternativeTitle at 
          WHERE at.novelId = n.id AND ${dbAltTitleCol} = ?
        )`;
        break;
      case 'contains':
      case 'normalized-contains':
        mainTitleCondition = `(${dbNameCol} LIKE '%' || ? || '%' OR ? LIKE '%' || ${dbNameCol} || '%')`;
        altTitleCondition = `EXISTS (
          SELECT 1 FROM AlternativeTitle at 
          WHERE at.novelId = n.id AND (${dbAltTitleCol} LIKE '%' || ? || '%' OR ? LIKE '%' || ${dbAltTitleCol} || '%')
        )`;
        break;
    }

    return `(${mainTitleCondition} OR ${altTitleCondition})`;
  });

  const whereCondition = `(${likeConditions.join(' OR ')})`;

  let query = `
    SELECT DISTINCT n.id, n.name, n.author, n.pluginId, n.path, n.cover,n.status,
           COALESCE(downloaded.count, 0) as chaptersDownloaded,
           COALESCE(unread.count, 0) as chaptersUnread,
           COALESCE(total.count, 0) as totalChapters
    FROM Novel n
    LEFT JOIN (
      SELECT novelId, COUNT(*) as count 
      FROM Chapter 
      WHERE isDownloaded = 1 
      GROUP BY novelId
    ) downloaded ON n.id = downloaded.novelId
    LEFT JOIN (
      SELECT novelId, COUNT(*) as count 
      FROM Chapter 
      WHERE unread = 1 
      GROUP BY novelId
    ) unread ON n.id = unread.novelId
    LEFT JOIN (
      SELECT novelId, COUNT(*) as count 
      FROM Chapter 
      GROUP BY novelId
    ) total ON n.id = total.novelId
    WHERE n.inLibrary = 1 AND ${whereCondition}`;

  // exclusion conditions
  const args: string[] = [];

  /*
   parameters for LIKE conditions
  For "contains" rules, the SQL checks containment in **both directions**:
    Main title condition:
    (dbNameCol LIKE '%' || ? || '%'        --> DB title contains search term
      OR ? LIKE '%' || dbNameCol || '%')   --> Search term contains DB title
   Alt title condition: same as above but for AlternativeTitle table.
   Each condition has 2 placeholders, so:
     - Main title check: push(title, title)
    - Alt title check:  push(title, title)
   Total: 4 pushes per search title when using "contains" rules.
   For "exact" rules, only equality is checked (dbNameCol = ?), so each check
 has only 1 placeholder → push(title) for main and push(title) for alt.
 */
  preparedTitles.forEach(title => {
    if (rule.includes('contains')) {
      args.push(title, title); // For main title (A like B or B like A)
      args.push(title, title); // For alt title (A like B or B like A)
    } else {
      args.push(title); // For main title
      args.push(title); // For alt title
    }
  });

  if (excludePluginId && excludePath) {
    query += ' AND NOT (n.pluginId = ? AND n.path = ?)';
    args.push(excludePluginId, excludePath);
  }

  const results = await getAllAsync<{
    id: number;
    name: string;
    author?: string;
    pluginId: string;
    path: string;
    cover?: string;
    chaptersDownloaded: number;
    chaptersUnread: number;
    totalChapters: number;
  }>([query, args]);

  if (results.length === 0) {
    return [];
  }
  // Get alternative titles for matched novels
  const altTitlesQuery = `SELECT novelId, title FROM AlternativeTitle WHERE novelId IN (${results
    .map(() => '?')
    .join(',')})`;
  const altTitles = await getAllAsync<{ novelId: number; title: string }>([
    altTitlesQuery,
    results.map(n => n.id),
  ]);

  // Group alternative titles by novelId
  const altTitlesMap = new Map<number, string[]>();
  altTitles.forEach(({ novelId, title }) => {
    if (!altTitlesMap.has(novelId)) {
      altTitlesMap.set(novelId, []);
    }
    altTitlesMap.get(novelId)!.push(title);
  });

  // Add alternative titles and matchType to results
  const resultsWithAltTitles = results.map(novel => ({
    ...novel,
    alternativeTitles: altTitlesMap.get(novel.id) || [],
    matchType: 'title' as const,
  }));

  return resultsWithAltTitles;
};

/**
 * check for any library match
 */
export const hasLibraryMatchAsync = async (
  searchTitle: string,
  searchTitleAlternatives: string[] = [],
  rule: MatchingRule = 'normalized-contains',
  excludePluginId?: string,
  excludePath?: string,
): Promise<boolean> => {
  const results = await findLibraryMatchesAsync(
    searchTitle,
    searchTitleAlternatives,
    rule,
    excludePluginId,
    excludePath,
  );

  return results.length > 0;
};

export const updateNovelHasMatch = async (novelId: number) => {
  const novel = await getFirstAsync<NovelInfo>([
    'SELECT * FROM Novel WHERE id = ?',
    [novelId],
  ]);
  if (novel) {
    const altTitles =
      (
        await getAllAsync<{ title: string }>([
          'SELECT title FROM AlternativeTitle WHERE novelId = ?',
          [novelId],
        ])
      )?.map(t => t.title) || [];
    const hasMatch = await hasLibraryMatchAsync(
      novel.name,
      altTitles,
      'normalized-contains',
      novel.pluginId,
      novel.path,
    );
    await runAsync([
      [
        'UPDATE Novel SET hasMatch = ? WHERE id = ?',
        [hasMatch ? 1 : 0, novel.id],
      ],
    ]);
  }
};

export const recalculateAllNovelHasMatch = async () => {
  const novels = await getAllAsync<NovelInfo>(['SELECT * FROM Novel']);
  for (const novel of novels) {
    await updateNovelHasMatch(novel.id);
  }
};

export const getLibraryNovelsFromDb = (
  sortOrder?: string,
  filter?: string,
  searchText?: string,
  downloadedOnlyMode?: boolean,
  limit?: number,
  offset?: number,
): NovelInfo[] => {
  let query = `SELECT n.*, 
                      CASE WHEN nt.novelId IS NOT NULL THEN 1 ELSE 0 END as hasNote
               FROM Novel n
               LEFT JOIN Note nt ON n.id = nt.novelId
               LEFT JOIN AlternativeTitle alt ON n.id = alt.novelId
               WHERE n.inLibrary = 1`;

  const params: (string | number)[] = [];

  if (filter) {
    query += ` AND ${filter} `;
  }
  if (downloadedOnlyMode) {
    query += ' ' + LibraryFilter.DownloadedOnly;
  }
  if (searchText) {
    query +=
      ' AND (n.name LIKE ? OR alt.title LIKE ? OR n.author LIKE ? OR n.genres LIKE ? OR n.summary LIKE ? OR nt.content LIKE ? OR n.pluginId LIKE ?)';
    params.push(
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
    );
  }
  query += ' GROUP BY n.id';

  if (sortOrder) {
    if (searchText) {
      query += ` ORDER BY 
                   CASE 
                     WHEN n.name LIKE ? THEN 1
                     WHEN alt.title LIKE ? THEN 2
                     WHEN n.author LIKE ? THEN 3  
                     WHEN n.genres LIKE ? THEN 4
                     WHEN n.summary LIKE ? THEN 5
                     WHEN nt.content LIKE ? THEN 6
                     WHEN n.pluginId LIKE ? THEN 7
                     ELSE 8
                   END,
                   ${sortOrder} `;
      params.push(
        `%${searchText}%`,
        `%${searchText}%`,
        `%${searchText}%`,
        `%${searchText}%`,
        `%${searchText}%`,
        `%${searchText}%`,
        `%${searchText}%`,
      );
    } else {
      query += ` ORDER BY ${sortOrder} `;
    }
  } else if (searchText) {
    query += ` ORDER BY 
                 CASE 
                   WHEN n.name LIKE ? THEN 1
                   WHEN alt.title LIKE ? THEN 2
                   WHEN n.author LIKE ? THEN 3  
                   WHEN n.genres LIKE ? THEN 4
                   WHEN n.summary LIKE ? THEN 5
                   WHEN nt.content LIKE ? THEN 6
                   WHEN n.pluginId LIKE ? THEN 7
                   ELSE 8
                 END,
                 n.name ASC `;
    params.push(
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
    );
  }

  if (limit !== undefined) {
    query += ' LIMIT ?';
    params.push(limit);

    if (offset !== undefined) {
      query += ' OFFSET ?';
      params.push(offset);
    }
  }

  return getAllSync<NovelInfo>([query, params]);
};

export const getLibraryNovelsCount = (
  filter?: string,
  searchText?: string,
  downloadedOnlyMode?: boolean,
): number => {
  let query = `SELECT COUNT(DISTINCT n.id) as count
               FROM Novel n
               LEFT JOIN Note nt ON n.id = nt.novelId
               LEFT JOIN AlternativeTitle alt ON n.id = alt.novelId
               WHERE n.inLibrary = 1`;

  const params: (string | number)[] = [];

  if (filter) {
    query += ` AND ${filter} `;
  }
  if (downloadedOnlyMode) {
    query += ' ' + LibraryFilter.DownloadedOnly;
  }
  if (searchText) {
    query +=
      ' AND (n.name LIKE ? OR alt.title LIKE ? OR n.author LIKE ? OR n.genres LIKE ? OR n.summary LIKE ? OR nt.content LIKE ? OR n.pluginId LIKE ?)';
    params.push(
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
      `%${searchText}%`,
    );
  }

  const result = getFirstSync<{ count: number }>([query, params]);
  return result?.count || 0;
};

export const getCategoryNovelCounts = (
  categoryNovelIds: number[][],
  filter?: string,
  searchText?: string,
  downloadedOnlyMode?: boolean,
): number[] => {
  return categoryNovelIds.map(novelIds => {
    if (novelIds.length === 0) return 0;

    let query = `SELECT COUNT(DISTINCT n.id) as count
                 FROM Novel n
                 LEFT JOIN Note nt ON n.id = nt.novelId
                 LEFT JOIN AlternativeTitle alt ON n.id = alt.novelId
                 WHERE n.inLibrary = 1 AND n.id IN (${novelIds
                   .map(() => '?')
                   .join(',')})`;

    const params: (string | number)[] = [...novelIds];
    if (searchText?.trim()) {
      query += ` AND (
        n.name LIKE ? OR 
        alt.title LIKE ? OR
        n.author LIKE ? OR 
        n.genres LIKE ? OR 
        n.summary LIKE ? OR 
        nt.content LIKE ? OR
        n.pluginId LIKE ?
      )`;
      const searchParam = `%${searchText}%`;
      params.push(
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam,
      );
    }

    if (filter) {
      query += ` AND ${filter}`;
    }
    if (downloadedOnlyMode) {
      query += ' ' + LibraryFilter.DownloadedOnly;
    }

    const result = getFirstSync<{ count: number }>([query, params]);
    return result?.count || 0;
  });
};
const getLibraryWithCategoryQuery = `SELECT n.*,
                                                  CASE WHEN nt.novelId IS NOT NULL THEN 1 ELSE 0 END as hasNote
                                           FROM Novel n
                                           LEFT JOIN Note nt ON n.id = nt.novelId
                                           WHERE n.inLibrary = 1`;
// `
//   SELECT *
//   FROM
//   (
//     SELECT NIL.*, chaptersUnread, chaptersDownloaded, lastReadAt, lastUpdatedAt
//     FROM
//     (
//       SELECT
//         Novel.*,
//         category,
//         categoryId
//       FROM
//       Novel LEFT JOIN (
//         SELECT NovelId, name as category, categoryId FROM (NovelCategory JOIN Category ON NovelCategory.categoryId = Category.id)
//       ) as NC ON Novel.id = NC.novelId
//       WHERE inLibrary = 1
//     ) as NIL
//     LEFT JOIN
//     (
//       SELECT
//         SUM(unread) as chaptersUnread, SUM(isDownloaded) as chaptersDownloaded,
//         novelId, MAX(readTime) as lastReadAt, MAX(updatedTime) as lastUpdatedAt
//       FROM Chapter
//       GROUP BY novelId
//     ) as C ON NIL.id = C.novelId
//   ) WHERE 1 = 1
// `;

export const getLibraryWithCategory = ({
  filter,
  searchText,
  sortOrder,
  downloadedOnlyMode,
}: {
  sortOrder?: string;
  filter?: string;
  searchText?: string;
  downloadedOnlyMode?: boolean;
}): LibraryNovelInfo[] => {
  let query = getLibraryWithCategoryQuery;
  const preparedArgument: (string | number | null)[] = [];

  if (filter) {
    // query += ` AND ${filter} `;
  }
  if (downloadedOnlyMode) {
    query += ' ' + LibraryFilter.DownloadedOnly;
  }

  if (searchText) {
    query += ' AND name LIKE ? ';
    preparedArgument.push(`%${searchText}%`);
  }

  if (sortOrder) {
    query += ` ORDER BY ${sortOrder} `;
  }

  const res = getAllSync<LibraryNovelInfo>([query, preparedArgument]);

  return res;
};
export const searchNovels = searchText => {
  if (!searchText?.trim()) {
    return [];
  }
  const query = `
    SELECT DISTINCT novels.*,
           COUNT(chapters.id) as totalChapters,
           COUNT(CASE WHEN chapters.isDownloaded = 1 THEN 1 END) as chaptersDownloaded,
           COUNT(CASE WHEN chapters.isUnread = 1 THEN 1 END) as chaptersUnread,
           MAX(chapters.dateRead) as lastReadAt,
           GROUP_CONCAT(categories.name) as categoryNames
    FROM novels
    LEFT JOIN chapters ON novels.id = chapters.novelId
    LEFT JOIN novelCategory ON novels.id = novelCategory.novelId
    LEFT JOIN categories ON novelCategory.categoryId = categories.id
    WHERE novels.name LIKE '%' || ? || '%'
    GROUP BY novels.id
    ORDER BY novels.name ASC
  `;
  return getAllSync([query, [searchText ?? '']]);
};
