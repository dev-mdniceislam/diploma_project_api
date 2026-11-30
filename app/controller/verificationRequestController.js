const mongoose = require('mongoose');
const VerificationRequest = require('../model/verificationRequestModel');
const CompanyProfile = require('../model/companyProfileModel');
const User = require('../model/userModel');
const catchAsync = require('../utils/catchAsync');
const deleteFileFromCloudinary = require('../middleware/fileDeleteMiddleware');
const getPublicIdFromUrl = require('../middleware/getPublicIdFromURL');
const sendEmail = require('../utils/sendEmail');
const { companyVerificationApprovedEmail } = require('../utils/emailPallets');

// multer-storage-cloudinary file.path-এ uploaded URL থাকে
const FILE_FIELD_MAP = {
  tradeLicense: 'trade_license',
  tin: 'tin',
  bin: 'bin',
  btebLetter: 'bteb_letter',
  addressProof: 'address_proof',
};

const REQUIRED_DOC_TYPES = ['trade_license', 'tin'];
const REVIEW_DECISIONS = ['approved', 'rejected'];
const STATUS_VALUES = ['pending', 'approved', 'rejected'];

const includeMessage = (request) => ({
  ...request,
  message: request.message ?? '',
});

// request fail হলে Cloudinary থেকে এই request-এর সব uploaded file মুছে ফেলা
const removeUploadedFiles = async (req) => {
  const files = Object.values(req.files || {}).flat();
  const publicIds = files
    .map((file) => getPublicIdFromUrl(file.path))
    .filter(Boolean);

  if (publicIds.length > 0) {
    await deleteFileFromCloudinary(publicIds);
  }
};

// @desc    Company verification application জমা দেওয়া
// @route   POST /api/verification
// @access  Private (company)
exports.submitVerification = catchAsync(async (req, res) => {
  const companyId = req.user.id;

  // Validation fail করলে file মুছে response পাঠানো
  const fail = async (statusCode, message) => {
    await removeUploadedFiles(req);
    return res.error(statusCode, message);
  };

  try {
    const profile = await CompanyProfile.findOne({ user: companyId })
      .select('isVerified')
      .lean();

    if (!profile) {
      return fail(
        404,
        'Company profile not found. Please complete your profile first.',
      );
    }

    if (profile.isVerified) {
      return fail(400, 'Your company is already verified');
    }

    const existingRequest = await VerificationRequest.findOne({
      company: companyId,
    })
      .sort({ createdAt: -1 })
      .select('status')
      .lean();

    if (existingRequest) {
      const statusMessage = {
        pending: 'Your verification request is pending',
        approved: 'Your company is already verified',
        rejected:
          'Your verification request was rejected. You cannot submit another request.',
      };
      return fail(
        409,
        statusMessage[existingRequest.status]
        || 'You have already submitted a verification request',
      );
    }

    const files = req.files || {};
    const documents = Object.entries(FILE_FIELD_MAP)
      .filter(([field]) => files[field]?.[0])
      .map(([field, type]) => ({
        type,
        url: files[field][0].path,
      }));

    if (documents.length === 0) {
      return fail(400, 'No verification document uploaded');
    }

    const uploadedTypes = documents.map((doc) => doc.type);
    const missing = REQUIRED_DOC_TYPES.filter(
      (type) => !uploadedTypes.includes(type),
    );

    if (missing.length > 0) {
      return fail(400, `Missing required documents: ${missing.join(', ')}`);
    }

    const message = req.body.message;
    if (typeof message !== 'string' || !message.trim()) {
      return fail(400, 'Please provide a verification message');
    }

    if (message.trim().length > 2000) {
      return fail(400, 'Message can be at most 2000 characters');
    }

    const request = await VerificationRequest.create({
      company: companyId,
      documents,
      message: message?.trim() || '',
    });

    return res.success(
      201,
      'Verification request submitted successfully',
      request,
    );
  } catch (err) {
    // DB error বা Mongoose validation error হলে file রাখা যাবে না
    await removeUploadedFiles(req);
    const duplicateFields = err.keyPattern || err.keyValue || {};
    if (
      err.code === 11000
      && Object.prototype.hasOwnProperty.call(duplicateFields, 'company')
      && Object.prototype.hasOwnProperty.call(duplicateFields, 'status')
    ) {
      return res.error(409, 'You have already submitted a verification request');
    }
    throw err;
  }
});

// @desc    নিজের সর্বশেষ verification request দেখা
// @route   GET /api/verification/me
// @access  Private (company)
exports.getMyVerification = catchAsync(async (req, res) => {
  const request = await VerificationRequest.findOne({ company: req.user.id })
    .sort({ createdAt: -1 })
    .lean();

  if (!request) {
    return res.error(404, 'No verification request found');
  }

  return res.success(
    200,
    'Verification request fetched successfully',
    includeMessage(request),
  );
});

exports.addMyVerificationMessage = catchAsync(async (req, res) => {
  const message = req.body.message;
  if (typeof message !== 'string' || !message.trim()) {
    return res.error(400, 'Please provide a verification message');
  }

  const normalizedMessage = message.trim();
  if (normalizedMessage.length > 2000) {
    return res.error(400, 'Message can be at most 2000 characters');
  }

  const request = await VerificationRequest.findOneAndUpdate(
    {
      company: req.user.id,
      status: 'pending',
      $or: [{ message: '' }, { message: null }],
    },
    { $set: { message: normalizedMessage } },
    { new: true, runValidators: true },
  ).lean();

  if (request) {
    return res.success(
      200,
      'Verification message saved successfully',
      includeMessage(request),
    );
  }

  const existingRequest = await VerificationRequest.findOne({
    company: req.user.id,
  })
    .sort({ createdAt: -1 })
    .select('status message')
    .lean();

  if (!existingRequest) {
    return res.error(404, 'No verification request found');
  }
  if (existingRequest.status !== 'pending') {
    return res.error(409, 'Only a pending request can be updated');
  }

  return res.error(409, 'A message has already been saved for this request');
});

// @desc    সব verification request list (status filter সহ)
// @route   GET /api/admin/verifications?status=pending&page=1&limit=10
// @access  Private (admin)
exports.listVerificationRequests = catchAsync(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
  const skip = (page - 1) * limit;

  const filter = {};
  if (STATUS_VALUES.includes(req.query.status)) {
    filter.status = req.query.status;
  }

  const [requests, total] = await Promise.all([
    VerificationRequest.find(filter)
      .populate('company', 'email')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    VerificationRequest.countDocuments(filter),
  ]);

  return res.success(200, 'Verification requests fetched successfully', {
    requests: requests.map(includeMessage),
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  });
});

// @desc    একটা verification request-এর detail (company profile সহ)
// @route   GET /api/admin/verifications/:id
// @access  Private (admin)
exports.getVerificationDetail = catchAsync(async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.error(400, 'Invalid request ID');
  }

  const request = await VerificationRequest.findById(id)
    .populate('company', 'email createdAt')
    .lean();

  if (!request) {
    return res.error(404, 'Verification request not found');
  }

  // company user delete হয়ে থাকলে populate null দেয়
  const companyUser = request.company;
  const profile = companyUser
    ? await CompanyProfile.findOne({ user: companyUser._id })
        .select('-__v')
        .lean()
    : null;

  return res.success(200, 'Verification detail fetched successfully', {
    ...request,
    message: request.message ?? '',
    companyProfile: profile,
    companyDeleted: !companyUser,
  });
});

// @desc    Approve বা reject করা
// @route   PATCH /api/admin/verifications/:id/review
// @access  Private (admin)
exports.reviewVerification = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { decision } = req.body;
  const rejectionReason =
    typeof req.body.rejectionReason === 'string'
      ? req.body.rejectionReason.trim()
      : '';

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.error(400, 'Invalid request ID');
  }

  if (!REVIEW_DECISIONS.includes(decision)) {
    return res.error(400, 'decision must be "approved" or "rejected"');
  }

  if (decision === 'rejected' && !rejectionReason) {
    return res.error(400, 'rejectionReason is required when rejecting');
  }

  const request = await VerificationRequest.findById(id);
  if (!request) {
    return res.error(404, 'Verification request not found');
  }

  if (request.status !== 'pending') {
    return res.error(400, `This request is already ${request.status}`);
  }

  // আগে company profile update, তারপর request status.
  // এভাবে profile update fail করলে request pending থাকে।
  if (decision === 'approved') {
    const profile = await CompanyProfile.findOneAndUpdate(
      { user: request.company },
      { isVerified: true },
    );

    if (!profile) {
      return res.error(404, 'Company profile not found');
    }
  }

  request.status = decision;
  request.reviewedBy = req.user.id;
  request.reviewedAt = new Date();
  request.rejectionReason = decision === 'rejected' ? rejectionReason : null;
  await request.save();

  let emailNotificationSent;
  if (decision === 'approved') {
    emailNotificationSent = false;
    try {
      const companyUser = await User.findById(request.company)
        .select('email name')
        .lean();

      if (companyUser?.email) {
        await sendEmail({
          email: companyUser.email,
          ...companyVerificationApprovedEmail(companyUser),
        });
        emailNotificationSent = true;
      } else {
        console.error(
          `Could not send company verification email: user ${request.company} has no email`,
        );
      }
    } catch (err) {
      console.error('Company verification email error:', err.message);
    }
  }

  const responseData = request.toObject();
  responseData.message = responseData.message ?? '';
  if (decision === 'approved') {
    responseData.emailNotificationSent = emailNotificationSent;
  }

  const message = decision === 'approved' && !emailNotificationSent
    ? 'Verification approved successfully, but notification email could not be sent'
    : `Verification ${decision} successfully`;

  return res.success(200, message, responseData);
});
