# Moderated roundtable

In Operations Lab select one to three compatible agents and open
**Moderated agent roundtable**. Choose restricted deployments. The three
seats propose, challenge and verify in selection order. A leading
`@name` addresses only that selected agent and preserves its role.
Otherwise the question goes to all selected agents. An unknown leading
mention blocks review. Limit each agenda to 4,096 UTF-8 bytes.

Select **Review round and recipients** and inspect the exact request
for each recipient. Confirm to start independent, deployment-pinned
sessions. Earlier answers do not flow into new sessions automatically.
A new review generates fresh request IDs and can incur new charges.
Use the existing same-ID retry control for an uncertain admission.

## Host a follow-up

1. Inspect completion in Live comparison. Choose **Read completed answer**
   in the roundtable. The result must be a string or have a string
   `final` field up to 16 KiB. Larger histories can exceed the event limit.
2. Edit the answer to remove secrets and unsafe instructions. Include up
   to six excerpts of 2 KiB each. The source agent label refers to the
   original speaker. The excerpts are operator edits, not signed quotes.
3. Ask a follow-up, review the recipients and confirm again. Excerpts
   stay selected until removed. Reloading the page clears the local
   meeting draft. Existing sessions remain on the server.

## Share one frame

Use browser display capture only where permitted. Choose a window with
no sensitive information. Capture requests video without audio, takes
one scaled JPEG and stops the stream. Check the full preview before
attaching it. Capture alone does not transmit the image. After launch,
the image is part of each recipient's stored input and can reach model
providers. Discarding the local frame does not erase saved session data.
Attachment resets at review. Re-enable it after editing a pending round.

Consumers receive an input with schema `sentra.roundtable.v1`, question,
perspective, constraint, excerpts (speaker and text) and optional image
(JPEG data URL). Use a guest that handles this format. Instructions
cannot enforce access restrictions. This feature does not grant remote
control or share a continuous display stream.
