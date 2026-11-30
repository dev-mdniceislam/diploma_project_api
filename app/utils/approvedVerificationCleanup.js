const VerificationRequest = require('../model/verificationRequestModel');
const { cloudinary } = require('../middleware/multerMiddleware');

const RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 15 * 60 * 1000;

const getCloudinaryAsset = (url) => {
  const parsedUrl = new URL(url);
  const pathSegments = parsedUrl.pathname.split('/').filter(Boolean);
  const uploadIndex = pathSegments.lastIndexOf('upload');

  if (uploadIndex < 1) {
    throw new Error('Verification document URL is not a Cloudinary upload URL');
  }

  const resourceType = pathSegments[uploadIndex - 1];
  if (!['image', 'raw', 'video'].includes(resourceType)) {
    throw new Error(`Unsupported Cloudinary resource type: ${resourceType}`);
  }

  let assetSegments = pathSegments.slice(uploadIndex + 1);
  const versionIndex = assetSegments.findIndex((segment) => /^v\d+$/.test(segment));
  if (versionIndex !== -1) {
    assetSegments = assetSegments.slice(versionIndex + 1);
  }

  if (assetSegments.length === 0) {
    throw new Error('Cloudinary document URL does not contain a public ID');
  }

  let publicId = decodeURIComponent(assetSegments.join('/'));
  if (resourceType !== 'raw') {
    const extensionIndex = publicId.lastIndexOf('.');
    const lastSlashIndex = publicId.lastIndexOf('/');
    if (extensionIndex > lastSlashIndex) {
      publicId = publicId.slice(0, extensionIndex);
    }
  }

  return { publicId, resourceType };
};

const deleteRequestFiles = async (documents) => {
  await Promise.all(
    documents.map(async (document) => {
      const { publicId, resourceType } = getCloudinaryAsset(document.url);
      const result = await cloudinary.uploader.destroy(publicId, {
        resource_type: resourceType,
      });

      if (!['ok', 'not found'].includes(result.result)) {
        throw new Error(
          `Cloudinary did not delete verification document ${publicId}`,
        );
      }
    }),
  );
};

let cleanupRunning = false;

const cleanupRequest = async (request) => {
  // Mongoose's MongoDB document identifier uses the _id field.
  const requestId = request._id; // eslint-disable-line no-underscore-dangle
  try {
    await deleteRequestFiles(request.documents);
    const deletion = await VerificationRequest.deleteOne({
      _id: requestId,
      status: 'approved',
      reviewedAt: request.reviewedAt,
    });

    if (deletion.deletedCount === 1) {
      console.log(`Deleted expired verification request ${requestId}`);
    }
  } catch (error) {
    console.error(
      `Could not clean up verification request ${requestId}:`,
      error.message,
    );
  }
};

const cleanupApprovedVerificationRequests = async () => {
  if (cleanupRunning) return;
  cleanupRunning = true;

  try {
    const cutoff = new Date(Date.now() - RETENTION_MS);
    const requests = await VerificationRequest.find({
      status: 'approved',
      reviewedAt: { $lte: cutoff },
    })
      .select('_id documents reviewedAt')
      .sort({ reviewedAt: 1 })
      .lean();

    await Promise.all(requests.map(cleanupRequest));
  } catch (error) {
    console.error('Verification cleanup job failed:', error.message);
  } finally {
    cleanupRunning = false;
  }
};

const startApprovedVerificationCleanup = () => {
  cleanupApprovedVerificationRequests();
  const interval = setInterval(
    cleanupApprovedVerificationRequests,
    CLEANUP_INTERVAL_MS,
  );
  interval.unref();
};

module.exports = { startApprovedVerificationCleanup };
