export const filePicker = {
  "filePicker.filePickerDialog.listingDenied":
    "Your bucket permissions do not allow listing existing files. You can still try uploading a new file.",
  "filePicker.filePickerDialog.listingFailed":
    "Could not load files from this bucket. Try again. You can still try uploading a new file.",
  "filePicker.filePickerDialog.retryListing": "Retry listing",
  "filePicker.filePickerDialog.assetActions": "Asset actions",
  "filePicker.filePickerDialog.commonMediaTypes":
    "Common image, video, audio, and document types.",
  "filePicker.filePickerDialog.copied": "Copied",
  "filePicker.filePickerDialog.copyUrl": "Copy URL",
  "filePicker.filePickerDialog.description":
    "Upload a new file or pick one previously uploaded to a configured bucket.",
  "filePicker.filePickerDialog.dropFileToGetStarted":
    "Drop a file above to get started.",
  "filePicker.filePickerDialog.dropFilesOrClick":
    "Drop files here or click to upload",
  "filePicker.filePickerDialog.failedToCopyUrl": "Failed to copy URL",
  "filePicker.filePickerDialog.failedToLoadBuckets": "Failed to load buckets",
  "filePicker.filePickerDialog.imagesOnlyTypes":
    "Images only (PNG, JPEG, WebP, GIF, SVG, AVIF).",
  "filePicker.filePickerDialog.loadMore": "Load more",
  "filePicker.filePickerDialog.loading": "Loading…",
  "filePicker.filePickerDialog.noBucketConfigured": "No bucket configured",
  "filePicker.filePickerDialog.noBucketDescription":
    "Add an S3-compatible bucket in Settings before you can upload files.",
  "filePicker.filePickerDialog.noFilesYet": "No files in this bucket yet",
  "filePicker.filePickerDialog.noImagesFormatDesc":
    "The bucket has other files, but none match common image formats.",
  "filePicker.filePickerDialog.noImagesYet": "No images in this bucket yet",
  "filePicker.filePickerDialog.noMatches": 'No matches for "{query}"',
  "filePicker.filePickerDialog.openInNewTab": "Open in new tab",
  "filePicker.filePickerDialog.pickAFile": "Pick a file",
  "filePicker.filePickerDialog.pickAnImage": "Pick an image",
  "filePicker.filePickerDialog.searchFilesPlaceholder": "Search files…",
  "filePicker.filePickerDialog.searchImagesPlaceholder": "Search images…",
  "filePicker.filePickerDialog.tryDifferentSearchOrLoadMore":
    "Try a different search, or load more files below.",
  "filePicker.filePickerDialog.uploadFailedAll": "Upload failed: {errors}",
  "filePicker.filePickerDialog.uploadFailedSome": "Some files failed: {errors}",
  "filePicker.filePickerDialog.uploadSizeLimit": "Up to 100 MB.",
  "filePicker.filePickerDialog.uploading": "Uploading…",
  "filePicker.filePickerDialog.useThis": "Use this",
  "filePicker.upload.vtexUploaded": "Saved to the store's VTEX",
  "filePicker.upload.savedToStudio": "Saved to Studio storage",
  "filePicker.upload.bucketRefused": "Your bucket refused the file.",
  "filePicker.upload.vtexMissingPermission": "The store refused the VTEX key.",
  "filePicker.upload.vtexTooLarge":
    "VTEX takes images up to 4 MB and videos up to 30 MB.",
  "filePicker.upload.vtexUnsupportedType":
    "VTEX doesn't take this file format.",
  "filePicker.upload.vtexFailed": "VTEX didn't take the file.",
  "filePicker.upload.optimizingVideo": "Compressing video… {percent}%",
  "filePicker.upload.tooLarge":
    "Over 100 MB even after compression. Shorten or compress it, then upload again.",
  "filePicker.vtexDelete.current": "Stored in the store's VTEX",
  "filePicker.vtexDelete.action": "Delete from VTEX",
  "filePicker.vtexDelete.title": "Delete this file from VTEX?",
  "filePicker.vtexDelete.warning":
    "{name} will be deleted from the store's VTEX and cleared from this field. Every other page that uses it will show a broken file. This can't be undone.",
  "filePicker.vtexDelete.cancel": "Cancel",
  "filePicker.vtexDelete.confirm": "Delete",
  "filePicker.vtexDelete.deleted": "Deleted from VTEX",
  "filePicker.vtexDelete.alreadyGone": "The file was already gone from VTEX",
  "filePicker.vtexDelete.failed": "Couldn't delete the file from VTEX",
} as const;
