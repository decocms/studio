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
  "filePicker.upload.bucketFallback":
    "Your bucket refused {name}, so it was saved to Studio storage ({error}).",
  "filePicker.upload.vtexUploaded": "Saved to the store's VTEX File Manager.",
  "filePicker.upload.vtexMissingPermission":
    "Saved to Studio storage: the VTEX key has no File Manager permission (vtex.file-manager:file-manager-read-write).",
  "filePicker.upload.vtexTooLarge":
    "Saved to Studio storage: VTEX takes images up to 4 MB.",
  "filePicker.upload.vtexUnsupportedType":
    "Saved to Studio storage: VTEX does not take this image format.",
  "filePicker.upload.vtexFailed":
    "Saved to Studio storage: VTEX did not take the image.",
} as const;
