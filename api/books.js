const { Client } = require('@notionhq/client');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const notion = new Client({ auth: process.env.NOTION_API_KEY });
  const databaseId = process.env.NOTION_DATABASE_ID;

  try {
    const response = await notion.databases.query({
      database_id: databaseId,
      sorts: [{ property: '완독일', direction: 'ascending' }]
    });

    const books = response.results.map((page) => {
      const props = page.properties;
      const title = props['책 제목']?.title?.[0]?.plain_text || '제목 없음';
      const finishDate = props['완독일']?.date?.start || '';
      const year = finishDate ? finishDate.substring(0, 4) : '미정';
      const pages = props['총 페이지']?.number || 0;
      const status = props['현황']?.status?.name || '';

      const spineFiles = props['책등 이미지']?.files || [];
      const spineImg = spineFiles[0]?.file?.url || spineFiles[0]?.external?.url || '';

      const coverFiles = props['책 표지']?.files || [];
      const coverImg = coverFiles[0]?.file?.url || coverFiles[0]?.external?.url || '';

      return {
        id: page.id,
        url: page.url,
        title,
        year,
        pages,
        status,
        spineImg,
        coverImg
      };
    });

    res.status(200).json({ books });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};