/*
 * Copyright 2020 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { MisconfigurationError } from '@aemformssubmission/aem-forms-submissionconfig-reader';

export default class RequestValidator {
  // Validation error messages
  static VALIDATION_ERRORS = {
    POST_BODY: {
      BODY_REQUIRED: 'body is required',
      FORM_SOURCE_URL_REQUIRED: 'formSourceUrl is required',
      DATA_REQUIRED: 'data is required',
    },
    MESSAGE: {
      FORMAT_INVALID: 'wrong message format msg.body.Message is required',
      HOSTNAME_REQUIRED: 'hostname is required',
      DATA_REQUIRED: 'data is required',
      FORM_SOURCE_URL_REQUIRED: 'formSourceUrl is required',
      FORM_PATH_REQUIRED: 'formPath is required',
    },
  };

  static validatePostBody(body) {
    const errors = [];
    if (!body) {
      errors.push(RequestValidator.VALIDATION_ERRORS.POST_BODY.BODY_REQUIRED);
    }
    if (!body?.formSourceUrl) {
      errors.push(RequestValidator.VALIDATION_ERRORS.POST_BODY.FORM_SOURCE_URL_REQUIRED);
    }
    if (!body?.data) {
      errors.push(RequestValidator.VALIDATION_ERRORS.POST_BODY.DATA_REQUIRED);
    }
    if (errors.length > 0) {
      throw new MisconfigurationError(errors.join(', '));
    }
  }

  static validateMessage(msg) {
    if (!msg.body.Message) {
      throw new MisconfigurationError(RequestValidator.VALIDATION_ERRORS.MESSAGE.FORMAT_INVALID);
    }
    const messageBody = JSON.parse(msg.body.Message);
    const { hostname, data } = messageBody.payload;
    if (!hostname) {
      throw new MisconfigurationError(RequestValidator.VALIDATION_ERRORS.MESSAGE.HOSTNAME_REQUIRED);
    }
    if (!data) {
      throw new MisconfigurationError(RequestValidator.VALIDATION_ERRORS.MESSAGE.DATA_REQUIRED);
    }
    const formSourceUrl = msg.body?.MessageAttributes?.url?.Value;
    if (!formSourceUrl) {
      throw new MisconfigurationError(RequestValidator.VALIDATION_ERRORS.MESSAGE.FORM_SOURCE_URL_REQUIRED);
    }
    const { pathname } = new URL(formSourceUrl);
    if (!pathname) {
      throw new MisconfigurationError(RequestValidator.VALIDATION_ERRORS.MESSAGE.FORM_PATH_REQUIRED);
    }
  }
}
