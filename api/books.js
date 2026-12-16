const { Client } = require('@notionhq/client');

function isSpineAspectRatio(buffer) {
  if (!buffer || buffer.length < 24) return false;
  let width = 0;
  let height = 0;

  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
    width = buffer.readUInt32BE(16);
    height = buffer.readUInt32BE(20);
  } else if (buffer[0] === 0xFF && buffer[1] === 0xD8) {
    let i = 2;
    while (i < buffer.length - 9) {
      if (buffer[i] === 0xFF) {
        const marker = buffer[i + 1];
        if (marker === 0xC0 || marker === 0xC1 || marker === 0xC2) {
          height = buffer.readUInt16BE(i + 5);
          width = buffer.readUInt16BE(i + 7);
          break;
        }
        const segmentLength = buffer.readUInt16BE(i + 2);
        i += 2 + segmentLength;
      } else {
        i++;
      }
    }
  }

  if (width === 0 || height === 0) return false;
  return height >= width * 2.0;
}

function getTodayKST() {
  const now = new Date();
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().split('T')[0];
}

async function fetchBookDetails(title, author, daumUrl, fallbackCover, isbn) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept-Language': 'ko-KR,ko;q=0.9'
  };

  let goodsId = '';
  let autoPages = 0;
  let spineUrl = '';
  let highResCover = fallbackCover || '';

  const isbnList = (isbn || '').trim().split(/\s+/).filter(Boolean);
  const isbn13 = isbnList.find((code) => code.length === 13) || isbnList[0] || '';
  const cleanTitle = title.replace(/\([^)]*\)/g, '').trim();

  try {
    if (daumUrl) {
      const daumRes = await fetch(daumUrl, { headers });
      const daumHtml = await daumRes.text();

      const yesMatch = daumHtml.match(/yes24\.com\/Product\/Goods\/(\d+)/i) ||
                       daumHtml.match(/GoodsNo=(\d+)/i);
      if (yesMatch && yesMatch[1]) {
        goodsId = yesMatch[1];
      }

      const daumSpecMatch = daumHtml.match(/페이지<\/dt>\s*<dd[^>]*>\s*(\d{2,4})/i);
      if (daumSpecMatch && daumSpecMatch[1]) {
        autoPages = Number(daumSpecMatch[1]);
      }
    }

    if (!goodsId || !autoPages) {
      const searchKeyword = isbn13
        ? `site:yes24.com/Product/Goods ${isbn13}`
        : `site:yes24.com/Product/Goods ${cleanTitle} ${author}`;
      const searchRes = await fetch(`https://search.daum.net/search?w=web&q=${encodeURIComponent(searchKeyword)}`, { headers });
      const searchHtml = await searchRes.text();

      if (!goodsId) {
        const webMatch = searchHtml.match(/yes24\.com\/Product\/Goods\/(\d+)/i);
        if (webMatch && webMatch[1]) {
          goodsId = webMatch[1];
        }
      }

      if (!autoPages) {
        const plainText = searchHtml.replace(/<[^>]+>/g, ' ');
        const strictSnippetMatch = plainText.match(/(\d{2,4})\s*쪽\s*\|\s*\d+g/) ||
                                   plainText.match(/(\d{2,4})\s*쪽\s*\|/);
        if (strictSnippetMatch && strictSnippetMatch[1]) {
          autoPages = Number(strictSnippetMatch[1]);
        }
      }
    }

    if (goodsId && !autoPages) {
      try {
        const yesDetailRes = await fetch(`https://www.yes24.com/Product/Goods/${goodsId}`, { headers });
        const yesHtml = await yesDetailRes.text();
        const yesPageMatch = yesHtml.match(/<td[^>]*class="txt lastCol"[^>]*>\s*(\d{2,4})\s*쪽/i) ||
                             yesHtml.match(/(\d{2,4})\s*쪽\s*\|\s*\d+g/);
        if (yesPageMatch && yesPageMatch[1]) {
          autoPages = Number(yesPageMatch[1]);
        }
      } catch (e) {}
    }

    if (!autoPages && isbn13) {
      try {
        const aladinRes = await fetch(`https://www.aladin.co.kr/m/mproduct.aspx?isbn=${isbn13}`, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
          }
        });
        const aladinHtml = await aladinRes.text();
        const aladinSpecMatch = aladinHtml.match(/(\d{2,4})[^\d|<]{1,3}\|\s*\d+g/);
        if (aladinSpecMatch && aladinSpecMatch[1]) {
          autoPages = Number(aladinSpecMatch[1]);
        }
      } catch (e) {}
    }

    if (goodsId) {
      const spineCandidates = [
        `https://image.yes24.com/goods/${goodsId}/SIDE/XL`,
        `https://image.yes24.com/goods/${goodsId}/SIDE/L`
      ];

      for (const candidate of spineCandidates) {
        const imgCheck = await fetch(candidate, {
          method: 'GET',
          headers: { ...headers, 'Referer': 'https://www.yes24.com/' }
        });

        const contentType = imgCheck.headers.get('content-type') || '';
        if (imgCheck.ok && contentType.startsWith('image/')) {
          const buffer = Buffer.from(await imgCheck.arrayBuffer());
          if (buffer.length > 1000 && isSpineAspectRatio(buffer)) {
            spineUrl = candidate;
            break;
          }
        }
      }

      const xlCover = `https://image.yes24.com/goods/${goodsId}/XL`;
      const coverCheck = await fetch(xlCover, {
        method: 'HEAD',
        headers: { ...headers, 'Referer': 'https://www.yes24.com/' }
      });
      if (coverCheck.ok) {
        highResCover = xlCover;
      }
    }
  } catch (e) {}

  return { spineUrl, autoPages, highResCover };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    if (req.method === 'GET' && req.query.img) {
      const imgRes = await fetch(req.query.img, {
        headers: {
          'Referer': 'https://www.yes24.com/',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      if (!imgRes.ok) return res.status(404).end();
      const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
      const buffer = Buffer.from(await imgRes.arrayBuffer());
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.status(200).send(buffer);
    }

    const notion = new Client({ auth: process.env.NOTION_API_KEY });
    const databaseId = process.env.NOTION_DATABASE_ID;
    const kakaoKey = process.env.KAKAO_REST_API_KEY;

    if (req.method === 'GET' && req.query.q) {
      const q = encodeURIComponent(req.query.q);
      const url = `https://dapi.kakao.com/v3/search/book?query=${q}&size=10`;
      const response = await fetch(url, {
        headers: { Authorization: `KakaoAK ${kakaoKey}` }
      });
      const data = await response.json();

      if (data.errorType) {
        return res.status(400).json({ error: `${data.errorType}: ${data.message}` });
      }

      const items = (data.documents || []).map((book) => ({
        title: book.title || '',
        author: (book.authors || []).join(', '),
        publisher: book.publisher || '',
        cover: book.thumbnail || '',
        url: book.url || '',
        isbn: book.isbn || ''
      }));

      return res.status(200).json({ items });
    }

    if (req.method === 'POST') {
      const { title, author, publisher, pages, cover, url, isbn, status, isManual, spineColor } = req.body;
      const today = getTodayKST();

      // 수동 추가이면서 사용자가 직접 색상을 지정한 경우, 강제 예스24 책등 덮어쓰기를 방지해 지정 색상이 보이도록 처리
      const shouldFetchOnline = !isManual;
      const fetched = shouldFetchOnline
        ? await fetchBookDetails(title, author, url, cover, isbn)
        : { spineUrl: '', autoPages: 0, highResCover: '' };

      const finalPages = Number(pages) > 0 ? Number(pages) : fetched.autoPages;
      const finalCover = fetched.highResCover || cover || '';

      const properties = {
        '책 제목': { title: [{ text: { content: title } }] },
        '저자': { rich_text: [{ text: { content: author || '' } }] },
        '총 페이지': { number: finalPages },
        '현황': { status: { name: status || '완료' } }
      };

      if (publisher) {
        properties['출판사'] = { select: { name: publisher } };
      }

      if (status === '완료' || status === '완독') {
        properties['완독일'] = { date: { start: today } };
      }

      if (spineColor) {
        properties['책등 색상'] = { rich_text: [{ text: { content: spineColor } }] };
      }

      if (finalCover) {
        properties['책 표지'] = {
          files: [{ name: 'cover.jpg', type: 'external', external: { url: finalCover } }]
        };
      }

      if (fetched.spineUrl) {
        properties['책등 이미지'] = {
          files: [{ name: 'spine.jpg', type: 'external', external: { url: fetched.spineUrl } }]
        };
      }

      const pagePayload = {
        parent: { database_id: databaseId },
        properties
      };

      if (finalCover) {
        pagePayload.cover = {
          type: 'external',
          external: { url: finalCover }
        };
      }

      const created = await notion.pages.create(pagePayload);

      return res.status(200).json({
        success: true,
        id: created.id,
        spineFound: !!fetched.spineUrl,
        pages: finalPages
      });
    }

    const response = await notion.databases.query({
      database_id: databaseId,
      sorts: [{ property: '완독일', direction: 'ascending' }]
    });

    const books = response.results.map((page) => {
      const props = page.properties;
      const title = props['책 제목']?.title?.[0]?.plain_text || '제목 없음';
      const author = props['저자']?.rich_text?.[0]?.plain_text || '';
      const publisher = props['출판사']?.select?.name || props['출판사']?.rich_text?.[0]?.plain_text || '';
      const finishDate = props['완독일']?.date?.start || '';
      const year = finishDate ? finishDate.substring(0, 4) : '미정';
      const pages = props['총 페이지']?.number || 0;
      const status = props['현황']?.status?.name || props['현황']?.select?.name || '';
      const spineColor = props['책등 색상']?.rich_text?.[0]?.plain_text || props['책등 색상']?.select?.name || '';

      const spineFiles = props['책등 이미지']?.files || [];
      let spineImg = spineFiles[0]?.file?.url || spineFiles[0]?.external?.url || '';
      if (spineImg.includes('image.yes24.com')) {
        spineImg = `/api/books?img=${encodeURIComponent(spineImg)}`;
      }

      const coverFiles = props['책 표지']?.files || [];
      const coverImg = coverFiles[0]?.file?.url || coverFiles[0]?.external?.url || '';

      return { id: page.id, url: page.url, title, author, publisher, year, pages, status, spineImg, coverImg, spineColor };
    });

    return res.status(200).json({ books });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};
