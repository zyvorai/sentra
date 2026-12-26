// domutils 4.1.0 fixes GHSA-67qx-9g9r-35qr and GHSA-42h4-gpjh-8xhf, but no
// longer re-exports these guards, which cheerio-select and css-select still use.
export * from 'domutils-upstream';
export {hasChildren, isCDATA, isComment, isDocument, isTag, isText} from 'domhandler';
