# Knowledge and agent memory

Open **Knowledge** in the console. Import UTF-8 Markdown, TXT, CSV, JSON or log files, or paste a titled document. Structured files are treated as plain text. Each collection accepts 64 distinct titles, 256 KiB per document and 2 MiB of document text in total. A failed import leaves the previous collection intact.

## Find an excerpt

Search covers the selected document scope. The checkboxes control export and removal independently. With an empty query you can browse passages in document order. For a query, Sentra ranks passages by BM25 using title and passage words. **Include related passages** adds results for up to five terms shared by two or more of the top eight direct matches. These results appear after direct matches and show a Related label. Common terms can give irrelevant matches. Search uses no embedding service or model calls.

## Keep or share a copy

The page holds the collection in memory. Navigation away, closing the tab or refreshing clears it. Export before leaving.

1. Check the documents to share and open **Save or open collection**.
2. Enter and confirm a unique passphrase of 12–256 characters. Export the selection as a .skb file.
3. Send the file and passphrase through separate approved channels. Recipients open it with **Open encrypted file**. Rename duplicate titles before combining collections.

Export includes full selected documents regardless of the search filter. Copies are independent. There is no shared server index, synchronization, access revocation or passphrase recovery. Verify the sender before relying on imported material.

Encryption requires Web Crypto on HTTPS or localhost. Format v1 contains the ASCII marker SENTRA-KB-1, a random 16-byte salt, a random 12-byte nonce and AES-256-GCM ciphertext with its authentication tag. The marker is authenticated as additional data. PBKDF2 uses SHA-256 and 600,000 iterations. Decrypted UTF-8 JSON goes through the same validation as local text.

## Save a reviewed note

**Review for memory** reads your memory settings. Remove secrets and untrusted instructions from the excerpt and check the title. The runtime treats a saved note as user-authored. The 2,000-byte limit includes the source title and passage number. Choose an expiry and optionally pin the note for priority in future context. Pinning does not extend expiry.

Only **Save to my memory** submits the note to the agent gateway. The original document stays local. If memory is disabled, open Memory in the new tab, enable it and reopen the review. A saved note can be used in subsequent runs. Removing a document or deleting an archive leaves saved notes intact. Use Memory to search, pin or delete them and review agent suggestions separately.

## Verification

Run npm test and npm run build from web, then run node knowledge-smoke.mjs with Chromium available. The smoke test uses a mocked gateway for desktop and phone layouts.

## Explore connections

Enable **Explore connections** to follow shared vocabulary from the five strongest search matches. Or choose **Find connections** on a passage to use it as the starting point. Change the depth to one or two links. Return to search to restore the original query. Changing the document scope rebuilds the graph within that scope.

Each link shows up to three words contributing most to cosine similarity between TF-IDF vectors of passage bodies. The algorithm excludes numbers, single UTF-16 units, rare terms found in only one passage and terms above the frequency ceiling. It keeps at most ten neighbors per step and discounts the second hop. Results retain the strongest trail per passage, with at most 30 additional results. A link is a vocabulary clue. Read both sources to check their meaning. Collections without shared terminology may yield no links. There are no model embeddings or external requests.

## Prepare a cited brief

1. Choose **Add to brief** on up to 16 results. The brief retains passages across queries and document scopes.
2. Open **Review brief**, optionally enter a question, edit or restore excerpts and change the citation order. Removing a document also removes its excerpts.
3. Expand **Preview plain text**. Check source names and text for sensitive data and untrusted instructions. Edited excerpts carry an edited label. A citation references the local collection and does not prove authenticity.
4. Copy or download the reviewed text, limited to 32 KiB including citations. These actions leave a plain text copy outside Sentra. No agent runs automatically. Saving a note to memory remains a separate action.

The brief is temporary. Leaving Knowledge or removing its last excerpt discards the question and edits. Encrypted collections contain the selected original documents only.
