# Changesets

This directory holds pending changesets for the `@sakutto/*` libraries.
The extension, examples, and other private packages are not versioned here.

The libraries form one fixed group, so they always share a version. Add a changeset for
every library-affecting change:

```sh
pnpm changeset
```

This fork does not run the upstream npm publish flow.
