/** Synthetic API responses. No requests to public services in the default suite. */
export function atom(entries, total = entries.length) {
  return new Response('<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">'
    + '<opensearch:totalResults>' + total + '</opensearch:totalResults>' + entries.join('') + '</feed>')
}

export function entry(id = '1706.03762v5') {
  return '<entry><id>http://arxiv.org/abs/' + id + '</id><title>Attention fixture</title>'
    + '<published>2017-06-12T00:00:00Z</published><author><name>Example Author</name></author>'
    + '<summary>' + 'Synthetic test summary. '.repeat(10) + '</summary></entry>'
}

export function work(doi = '10.48550/arXiv.1706.03762') {
  return {
    id: 'https://openalex.org/W100', doi: 'https://doi.org/' + doi, display_name: 'Attention fixture',
    cited_by_count: 1234, referenced_works: ['https://openalex.org/W111'], publication_year: 2017,
  }
}

export function literatureFetch(url) {
  const source = new URL(url)
  if (source.hostname === 'export.arxiv.org') return atom([entry()])
  if (source.hostname === 'api.openalex.org') {
    if (source.pathname === '/works') return Response.json({ results: [work('10.1111/example')] })
    const doi = source.pathname.split('/works/https://doi.org/')[1]
    if (doi) return Response.json(work(decodeURIComponent(doi)))
  }
  if (source.hostname === 'doi.org') return new Response('@article{example,title={Test}}')
  throw new Error('Unexpected literature fixture URL ' + url)
}
