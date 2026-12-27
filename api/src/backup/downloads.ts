/** How long a prepared download waits to be fetched. */
export const DOWNLOAD_MINUTES = 15;

/** A prepared download is named after its run, and nothing else in the folder is touched. */
export const DOWNLOAD_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
