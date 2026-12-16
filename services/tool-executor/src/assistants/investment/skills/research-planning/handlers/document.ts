import { SUPPLIED_SOURCE } from '../constants';

export async function getDocument(params: any, suppliedDocuments: any[]) {
  const supplied = suppliedDocuments.find(function (d: any) { return d.id === params.documentId; }) || null;
  if (supplied) {
    return { document: Object.assign({}, supplied, { source: SUPPLIED_SOURCE }), foundIn: SUPPLIED_SOURCE, source: SUPPLIED_SOURCE, status: 'local', notice: 'Document returned from the request input supplied by the caller.' };
  }
  return { document: null, foundIn: null, source: SUPPLIED_SOURCE, status: 'local', notice: 'No matching supplied document was found for that ID. This action reads only the documents supplied with the request; web search results are public source pointers and are not retrievable documents.' };
}
