<?php
declare(strict_types=1);

$rememberLifetime = 30 * 24 * 60 * 60;
if (ini_set('session.gc_maxlifetime', (string)$rememberLifetime) === false) {
    throw new RuntimeException('Unable to configure session lifetime.');
}
session_set_cookie_params([
    'httponly' => true,
    'secure' => !empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off',
    'samesite' => 'Strict',
]);
session_start();

require __DIR__ . '/database/connection.php';

function respond(array $data, int $status = 200): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($data, JSON_UNESCAPED_UNICODE);
    exit;
}

function redirectTo(string $path): void
{
    header('Location: ' . $path);
    exit;
}

function currentUser(): ?array
{
    return $_SESSION['user'] ?? null;
}

function requireUser(?string $role = null): array
{
    global $pdo;
    $sessionUser = currentUser();
    if (!$sessionUser) {
        respond(['error' => 'Please sign in with an account that has permission.'], 401);
    }
    $statement = $pdo->prepare(
        'SELECT id, full_name, username, email, mobile, address, role, is_active FROM users WHERE id = ?'
    );
    $statement->execute([(int)$sessionUser['id']]);
    $user = $statement->fetch();
    if (!$user || (int)$user['is_active'] !== 1) {
        unset($_SESSION['user']);
        respond(['error' => 'This account is inactive or no longer available. Please sign in with an active account.'], 401);
    }
    if ($role !== null && $user['role'] !== $role) {
        respond(['error' => 'Please sign in with an account that has permission.'], 401);
    }
    $_SESSION['user'] = $user;
    return $user;
}

function lockActiveAdminIds(PDO $pdo): array
{
    $statement = $pdo->query("SELECT id FROM users WHERE role = 'admin' AND is_active = 1 FOR UPDATE");
    return array_map('intval', $statement->fetchAll(PDO::FETCH_COLUMN));
}

function requireAnotherActiveAdmin(PDO $pdo, array $activeAdminIds, int $accountId): void
{
    $remainingAdmins = array_filter(
        $activeAdminIds,
        static function (int $adminId) use ($accountId): bool {
            return $adminId !== $accountId;
        }
    );
    if (count($remainingAdmins) < 1) {
        $pdo->rollBack();
        respond(['error' => 'The last active administrator cannot be deactivated or changed to a resident.'], 409);
    }
}

function input(string $key, int $maxLength = 5000): string
{
    $value = trim((string)($_POST[$key] ?? ''));
    if (strlen($value) > $maxLength) {
        respond(['error' => 'One of the submitted fields is too long.'], 422);
    }
    return $value;
}

function isTodayOrFutureDate(string $date): bool
{
    $timezone = new DateTimeZone('Asia/Manila');
    $parsedDate = DateTimeImmutable::createFromFormat('!Y-m-d', $date, $timezone);
    return $parsedDate !== false &&
        $parsedDate->format('Y-m-d') === $date &&
        $parsedDate >= new DateTimeImmutable('today', $timezone);
}

function isValidReportPin(string $location, mixed $latitude, mixed $longitude): bool
{
    return preg_match('/\bCalero\b/i', $location) === 1 &&
        preg_match('/\bJose Panganiban\b/i', $location) === 1 &&
        $latitude !== false && $longitude !== false &&
        $latitude >= -90 && $latitude <= 90 &&
        $longitude >= -180 && $longitude <= 180;
}

function notifyUser(PDO $pdo, int $userId, string $preference, string $title, string $message): void
{
    $preferenceColumns = [
        'report_updates' => 'report_updates',
        'announcement_updates' => 'announcement_updates',
        'activity_updates' => 'activity_updates',
    ];
    if (!isset($preferenceColumns[$preference])) {
        throw new LogicException('Unknown notification preference.');
    }

    $preferenceStatement = $pdo->prepare(
        'SELECT ' . $preferenceColumns[$preference] . ' FROM user_preferences WHERE user_id = ?'
    );
    $preferenceStatement->execute([$userId]);
    $enabled = $preferenceStatement->fetchColumn();
    if ($enabled !== false && (int)$enabled !== 1) {
        return;
    }

    $statement = $pdo->prepare(
        'INSERT INTO notifications (user_id, title, message) VALUES (?, ?, ?)'
    );
    $statement->execute([$userId, $title, $message]);
}

function ensureUserPreferencesTable(PDO $pdo): void
{
    $pdo->exec(
        'CREATE TABLE IF NOT EXISTS user_preferences (
            user_id BIGINT UNSIGNED NOT NULL,
            report_updates TINYINT(1) NOT NULL DEFAULT 1,
            announcement_updates TINYINT(1) NOT NULL DEFAULT 1,
            activity_updates TINYINT(1) NOT NULL DEFAULT 1,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id),
            CONSTRAINT user_preferences_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
        ) ENGINE=InnoDB'
    );
}

function ensureCleanupEventCompletionsTable(PDO $pdo): void
{
    $pdo->exec(
        'CREATE TABLE IF NOT EXISTS cleanup_event_completions (
            announcement_id BIGINT UNSIGNED NOT NULL,
            completed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (announcement_id),
            CONSTRAINT cleanup_event_completions_announcement_fk FOREIGN KEY (announcement_id)
                REFERENCES announcements (id) ON DELETE CASCADE
        ) ENGINE=InnoDB'
    );
}

function ensureReportPhotoAnalysesTable(PDO $pdo): void
{
    $pdo->exec(
        'CREATE TABLE IF NOT EXISTS report_photo_analyses (
            report_id BIGINT UNSIGNED NOT NULL,
            photo_number TINYINT UNSIGNED NOT NULL,
            scenario TEXT NOT NULL,
            waste_type VARCHAR(255) NOT NULL,
            solution TEXT NOT NULL,
            suggested_category VARCHAR(80) NOT NULL,
            PRIMARY KEY (report_id, photo_number),
            CONSTRAINT report_photo_analyses_report_fk FOREIGN KEY (report_id) REFERENCES reports (id) ON DELETE CASCADE
        ) ENGINE=InnoDB'
    );
}

function ensureReportCommentsTable(PDO $pdo): void
{
    $pdo->exec(
        'CREATE TABLE IF NOT EXISTS report_comments (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            report_id BIGINT UNSIGNED NOT NULL,
            author_name VARCHAR(255) NOT NULL,
            message TEXT NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            INDEX report_comments_report_created_idx (report_id, created_at, id),
            CONSTRAINT report_comments_report_fk FOREIGN KEY (report_id) REFERENCES reports (id) ON DELETE CASCADE
        ) ENGINE=InnoDB'
    );
}

function attachReportImages(PDO $pdo, array $reports): array
{
    if (!$reports) {
        return $reports;
    }

    $reportIds = [];
    foreach ($reports as $report) {
        $reportIds[] = (int)$report['id'];
    }
    $placeholders = implode(',', array_fill(0, count($reportIds), '?'));
    $statement = $pdo->prepare(
        "SELECT id, report_id FROM report_images WHERE report_id IN ($placeholders) ORDER BY id"
    );
    $statement->execute($reportIds);
    $imagesByReport = [];
    foreach ($statement->fetchAll() as $image) {
        $imagesByReport[$image['report_id']][] = ['id' => (int)$image['id']];
    }

    foreach ($reports as &$report) {
        $report['images'] = $imagesByReport[$report['id']] ?? [];
    }
    unset($report);
    return $reports;
}

function attachReportPhotoAnalyses(PDO $pdo, array $reports): array
{
    if (!$reports) {
        return $reports;
    }

    $reportIds = array_map(static function (array $report): int { return (int)$report['id']; }, $reports);
    $placeholders = implode(',', array_fill(0, count($reportIds), '?'));
    $statement = $pdo->prepare(
        "SELECT report_id, photo_number, scenario, waste_type, solution, suggested_category
         FROM report_photo_analyses WHERE report_id IN ($placeholders) ORDER BY report_id, photo_number"
    );
    $statement->execute($reportIds);
    $analysesByReport = [];
    foreach ($statement->fetchAll() as $analysis) {
        $analysesByReport[$analysis['report_id']][] = [
            'photo_number' => (int)$analysis['photo_number'],
            'scenario' => $analysis['scenario'],
            'waste_type' => $analysis['waste_type'],
            'solution' => $analysis['solution'],
            'suggested_category' => $analysis['suggested_category'],
        ];
    }

    foreach ($reports as &$report) {
        $report['photo_analyses'] = $analysesByReport[$report['id']] ?? [];
    }
    unset($report);
    return $reports;
}

function attachAnnouncementImages(PDO $pdo, array $announcements): array
{
    if (!$announcements) {
        return $announcements;
    }

    $announcementIds = array_map(static function (array $announcement): int {
        return (int)$announcement['id'];
    }, $announcements);
    $placeholders = implode(',', array_fill(0, count($announcementIds), '?'));
    $statement = $pdo->prepare(
        "SELECT id, announcement_id FROM announcement_images WHERE announcement_id IN ($placeholders) ORDER BY id"
    );
    $statement->execute($announcementIds);
    $imagesByAnnouncement = [];
    foreach ($statement->fetchAll() as $image) {
        $imagesByAnnouncement[$image['announcement_id']][] = ['id' => (int)$image['id']];
    }

    foreach ($announcements as &$announcement) {
        $announcement['images'] = $imagesByAnnouncement[$announcement['id']] ?? [];
    }
    unset($announcement);
    return $announcements;
}

function uploadedImageFiles(string $fieldName, string $ownerType, bool $includeHash = false): array
{
    $uploadedFiles = $_FILES[$fieldName] ?? null;
    if ($uploadedFiles === null) {
        return [];
    }
    foreach (['name', 'tmp_name', 'error', 'size'] as $field) {
        if (!isset($uploadedFiles[$field]) || !is_array($uploadedFiles[$field])) {
            respond(['error' => 'The selected photos could not be processed.'], 422);
        }
    }
    if (count($uploadedFiles['name']) > 5) {
        $article = $ownerType === 'announcement' ? 'an ' : 'a ';
        respond(['error' => 'You can attach up to 5 photos to ' . $article . $ownerType . '.'], 422);
    }

    $photos = [];
    $allowedMimeTypes = ['image/jpeg', 'image/png', 'image/webp'];
    $fileInfo = new finfo(FILEINFO_MIME_TYPE);
    foreach ($uploadedFiles['name'] as $index => $unusedName) {
        $uploadError = $uploadedFiles['error'][$index] ?? UPLOAD_ERR_NO_FILE;
        if ($uploadError === UPLOAD_ERR_NO_FILE) {
            continue;
        }
        if ($uploadError !== UPLOAD_ERR_OK) {
            respond(['error' => 'A photo could not be uploaded. Check its size and try again.'], 422);
        }
        $temporaryPath = $uploadedFiles['tmp_name'][$index] ?? '';
        $fileSize = (int)($uploadedFiles['size'][$index] ?? 0);
        if ($fileSize < 1 || $fileSize > 5 * 1024 * 1024 || !is_uploaded_file($temporaryPath)) {
            respond(['error' => 'Each photo must be smaller than or equal to 5 MB.'], 422);
        }
        $mimeType = $fileInfo->file($temporaryPath);
        $imageInfo = @getimagesize($temporaryPath);
        if (!in_array($mimeType, $allowedMimeTypes, true) ||
            !is_array($imageInfo) || $imageInfo['mime'] !== $mimeType) {
            respond(['error' => 'Photos must be valid JPEG, PNG, or WebP images.'], 422);
        }
        $imageData = file_get_contents($temporaryPath);
        if ($imageData === false) {
            throw new RuntimeException('Unable to read uploaded ' . $ownerType . ' photo.');
        }
        $photo = [
            'content_type' => $mimeType,
            'data' => $imageData,
        ];
        if ($includeHash) {
            $photo['hash'] = hash('sha256', $imageData);
        }
        $photos[] = $photo;
    }
    return $photos;
}

function uploadedReportPhotos(): array
{
    return uploadedImageFiles('photos', 'report', true);
}

function uploadedAnnouncementPhotos(): array
{
    return uploadedImageFiles('announcement_photos', 'announcement');
}

function analyzeReportPhotos(array $photos): array
{
    $apiKey = getenv('KALINISAN_GEMINI_API_KEY');
    if (!$apiKey) {
        respond(['error' => 'Photo analysis is not configured. Please contact the site administrator.'], 503);
    }
    if (!function_exists('curl_init')) {
        error_log('Kalinisan Gemini photo analysis requires the PHP cURL extension.');
        respond(['error' => 'Photo analysis is temporarily unavailable. Please try again later.'], 503);
    }

    $parts = [[
        'text' => 'Analyze each attached image independently for a community waste or cleanliness report in the Philippines. Return exactly one result per image, in the same order, matching Photo #1 to the first image, Photo #2 to the second, and so on. Describe only what is visible; do not identify people or infer personal details. If an image does not show a waste or cleanliness issue, state that clearly. For each image return a concise visible scenario, likely waste type if identifiable (otherwise "Unclear"), a practical and safe possible solution suitable for the local community, and one suggested_category chosen from exactly: Litter, Overflowing Trash Bin, Clogged Drain, Illegal Dumping, Uncollected Garbage, Other. Do not claim certainty beyond the visual evidence.',
    ]];
    foreach ($photos as $index => $photo) {
        $parts[] = ['text' => 'Photo #' . ($index + 1) . ':'];
        $parts[] = [
            'inline_data' => [
                'mime_type' => $photo['content_type'],
                'data' => base64_encode($photo['data']),
            ],
        ];
    }
    $requestBody = json_encode([
        'contents' => [['parts' => $parts]],
        'generationConfig' => [
            'responseMimeType' => 'application/json',
            'responseSchema' => [
                'type' => 'OBJECT',
                'properties' => [
                    'photo_results' => [
                        'type' => 'ARRAY',
                        'items' => [
                            'type' => 'OBJECT',
                            'properties' => [
                                'scenario' => ['type' => 'STRING'],
                                'waste_type' => ['type' => 'STRING'],
                                'suggested_category' => [
                                    'type' => 'STRING',
                                    'enum' => ['Litter', 'Overflowing Trash Bin', 'Clogged Drain', 'Illegal Dumping', 'Uncollected Garbage', 'Other'],
                                ],
                                'solution' => ['type' => 'STRING'],
                            ],
                            'required' => ['scenario', 'waste_type', 'suggested_category', 'solution'],
                        ],
                    ],
                ],
                'required' => ['photo_results'],
            ],
            'maxOutputTokens' => 1000,
        ],
    ]);
    if ($requestBody === false) {
        throw new RuntimeException('Unable to prepare photo analysis request.');
    }

    $model = getenv('KALINISAN_GEMINI_MODEL') ?: 'gemini-3.5-flash-lite';
    $url = 'https://generativelanguage.googleapis.com/v1beta/models/' .
        rawurlencode($model) . ':generateContent';
    $curl = curl_init($url);
    curl_setopt_array($curl, [
        CURLOPT_POST => true,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_HTTPHEADER => [
            'x-goog-api-key: ' . $apiKey,
            'Content-Type: application/json',
        ],
        CURLOPT_POSTFIELDS => $requestBody,
        CURLOPT_CONNECTTIMEOUT => 10,
        CURLOPT_TIMEOUT => 60,
    ]);
    $responseBody = curl_exec($curl);
    $httpStatus = (int)curl_getinfo($curl, CURLINFO_HTTP_CODE);
    $curlError = curl_error($curl);
    curl_close($curl);
    if (!is_string($responseBody) || $httpStatus < 200 || $httpStatus >= 300) {
        error_log('Kalinisan Gemini photo analysis request failed: ' . ($curlError ?: 'HTTP ' . $httpStatus));
        respond(['error' => 'Photo analysis failed. Please try again later.'], 502);
    }

    $providerResponse = json_decode($responseBody, true);
    $outputText = '';
    foreach ($providerResponse['candidates'][0]['content']['parts'] ?? [] as $part) {
        if (isset($part['text']) && is_string($part['text'])) {
            $outputText .= $part['text'];
        }
    }
    $categories = ['Litter', 'Overflowing Trash Bin', 'Clogged Drain', 'Illegal Dumping', 'Uncollected Garbage', 'Other'];
    $providerAnalysis = json_decode($outputText, true);
    if (!is_array($providerAnalysis) ||
        !isset($providerAnalysis['photo_results']) ||
        !is_array($providerAnalysis['photo_results']) ||
        count($providerAnalysis['photo_results']) !== count($photos)) {
        error_log('Kalinisan Gemini photo analysis returned an invalid response.');
        respond(['error' => 'Photo analysis did not return a result for every photo. Please try again.'], 502);
    }
    $photoResults = [];
    foreach ($providerAnalysis['photo_results'] as $photoResult) {
        if (!is_array($photoResult)) {
            error_log('Kalinisan Gemini photo analysis omitted a required result field.');
            respond(['error' => 'Photo analysis returned an incomplete result. Please try again.'], 502);
        }
        foreach (['scenario', 'waste_type', 'solution'] as $field) {
            if (!isset($photoResult[$field]) || !is_string($photoResult[$field]) || trim($photoResult[$field]) === '') {
                error_log('Kalinisan Gemini photo analysis omitted a required result field.');
                respond(['error' => 'Photo analysis returned an incomplete result. Please try again.'], 502);
            }
            $photoResult[$field] = trim($photoResult[$field]);
        }
        if (!isset($photoResult['suggested_category']) ||
            !in_array($photoResult['suggested_category'], $categories, true)) {
            error_log('Kalinisan Gemini photo analysis returned an invalid category.');
            respond(['error' => 'Photo analysis returned an invalid category. Please try again.'], 502);
        }
        $photoResults[] = $photoResult;
    }

    $categoryCounts = array_count_values(array_column($photoResults, 'suggested_category'));
    $suggestedCategory = $photoResults[0]['suggested_category'];
    foreach ($photoResults as $photoResult) {
        if ($categoryCounts[$photoResult['suggested_category']] > $categoryCounts[$suggestedCategory]) {
            $suggestedCategory = $photoResult['suggested_category'];
        }
    }
    return [
        'suggested_category' => $suggestedCategory,
        'scenario' => $photoResults[0]['scenario'],
        'waste_type' => $photoResults[0]['waste_type'],
        'solution' => $photoResults[0]['solution'],
        'photo_results' => $photoResults,
    ];
}

$action = (string)($_GET['action'] ?? '');
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

try {
    switch ($action) {
        case 'register':
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $fullName = input('fullname', 120);
            $username = input('username', 40);
            $mobile = input('mobile', 30);
            $email = strtolower(input('email', 190));
            $address = input('address', 255);
            $password = (string)($_POST['password'] ?? '');
            if ($fullName === '' || $username === '' || $mobile === '' || $address === '' ||
                !filter_var($email, FILTER_VALIDATE_EMAIL) || strlen($password) < 8 || strlen($password) > 1024) {
                respond(['error' => 'Complete all fields with a valid email and a password of at least 8 characters.'], 422);
            }
            $statement = $pdo->prepare(
                'INSERT INTO users (full_name, username, email, mobile, address, password_hash)
                 VALUES (?, ?, ?, ?, ?, ?)'
            );
            try {
                $statement->execute([$fullName, $username, $email, $mobile, $address, password_hash($password, PASSWORD_DEFAULT)]);
            } catch (PDOException $exception) {
                if ($exception->getCode() === '23000') {
                    respond(['error' => 'That username or email is already registered.'], 409);
                }
                throw $exception;
            }
            redirectTo('html/login.html?registered=1');

        case 'login':
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $identity = input('username', 190);
            $password = (string)($_POST['password'] ?? '');
            $statement = $pdo->prepare(
                'SELECT id, full_name, username, email, mobile, address, password_hash, role, is_active
                 FROM users WHERE username = ? OR email = ? LIMIT 1'
            );
            $statement->execute([$identity, strtolower($identity)]);
            $user = $statement->fetch();
            if (!$user || !password_verify($password, $user['password_hash'])) {
                respond(['error' => 'Email/username or password is incorrect.'], 401);
            }
            if ((int)$user['is_active'] !== 1) {
                respond(['error' => 'This account has been deactivated. Contact a barangay administrator.'], 403);
            }
            session_regenerate_id(true);
            unset($user['password_hash']);
            $_SESSION['user'] = $user;
            if (($_POST['remember_me'] ?? '') === '1') {
                $cookieParams = session_get_cookie_params();
                if (!setcookie(session_name(), session_id(), [
                    'expires' => time() + $rememberLifetime,
                    'path' => $cookieParams['path'],
                    'domain' => $cookieParams['domain'],
                    'secure' => $cookieParams['secure'],
                    'httponly' => $cookieParams['httponly'],
                    'samesite' => $cookieParams['samesite'] ?? 'Strict',
                ])) {
                    throw new RuntimeException('Unable to set the remembered login cookie.');
                }
            }
            redirectTo($user['role'] === 'admin' ? 'html/admin-dashboard.html' : 'html/index.html');

        case 'logout':
            $_SESSION = [];
            if (ini_get('session.use_cookies')) {
                $params = session_get_cookie_params();
                setcookie(session_name(), '', time() - 42000, $params['path'], $params['domain'], $params['secure'], $params['httponly']);
            }
            session_destroy();
            redirectTo('html/login.html');

        case 'me':
            $user = requireUser();
            respond(['user' => $user]);

        case 'admin-users':
            requireUser('admin');
            if ($method !== 'GET') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $search = trim((string)($_GET['q'] ?? ''));
            if (strlen($search) > 120) {
                respond(['error' => 'Search text must be 120 characters or fewer.'], 422);
            }
            $roleFilter = (string)($_GET['role'] ?? 'all');
            $statusFilter = (string)($_GET['status'] ?? 'all');
            if (!in_array($roleFilter, ['all', 'resident', 'admin'], true) ||
                !in_array($statusFilter, ['all', 'active', 'inactive'], true)) {
                respond(['error' => 'Choose a valid account filter.'], 422);
            }
            $pageNumber = max(1, (int)($_GET['page'] ?? 1));
            $pageSize = 20;
            $where = [];
            $bindings = [];
            if ($search !== '') {
                $where[] = '(full_name LIKE ? OR username LIKE ? OR email LIKE ? OR mobile LIKE ?)';
                $searchTerm = '%' . $search . '%';
                array_push($bindings, $searchTerm, $searchTerm, $searchTerm, $searchTerm);
            }
            if ($roleFilter !== 'all') {
                $where[] = 'role = ?';
                $bindings[] = $roleFilter;
            }
            if ($statusFilter !== 'all') {
                $where[] = 'is_active = ?';
                $bindings[] = $statusFilter === 'active' ? 1 : 0;
            }
            $whereSql = $where ? ' WHERE ' . implode(' AND ', $where) : '';
            $statement = $pdo->prepare('SELECT COUNT(*) FROM users' . $whereSql);
            $statement->execute($bindings);
            $total = (int)$statement->fetchColumn();
            $totalPages = max(1, (int)ceil($total / $pageSize));
            $pageNumber = min($pageNumber, $totalPages);
            $offset = ($pageNumber - 1) * $pageSize;
            $statement = $pdo->prepare(
                'SELECT id, full_name, username, email, mobile, address, role, is_active, created_at
                 FROM users' . $whereSql . " ORDER BY created_at DESC, id DESC LIMIT $pageSize OFFSET $offset"
            );
            $statement->execute($bindings);
            $users = $statement->fetchAll();
            $counts = $pdo->query(
                'SELECT COUNT(*) AS total,
                        COALESCE(SUM(is_active = 1), 0) AS active,
                        COALESCE(SUM(is_active = 0), 0) AS inactive,
                        COALESCE(SUM(role = \'resident\'), 0) AS residents,
                        COALESCE(SUM(role = \'admin\'), 0) AS admins
                 FROM users'
            )->fetch();
            respond([
                'users' => $users,
                'counts' => $counts,
                'total' => $total,
                'page' => $pageNumber,
                'total_pages' => $totalPages,
            ]);

        case 'admin-user-save':
            $admin = requireUser('admin');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $accountId = filter_var($_POST['id'] ?? '0', FILTER_VALIDATE_INT);
            if ($accountId === false || $accountId < 0) {
                respond(['error' => 'Choose a valid account.'], 422);
            }
            $fullName = input('full_name', 120);
            $username = input('username', 40);
            $email = strtolower(input('email', 190));
            $mobile = input('mobile', 30);
            $address = input('address', 255);
            $role = input('role', 10);
            $password = (string)($_POST['password'] ?? '');
            if ($fullName === '' || $username === '' || $mobile === '' || $address === '' ||
                !filter_var($email, FILTER_VALIDATE_EMAIL) || !in_array($role, ['resident', 'admin'], true)) {
                respond(['error' => 'Enter valid account details and choose a valid role.'], 422);
            }
            if (($accountId === 0 && (strlen($password) < 8 || strlen($password) > 1024)) ||
                ($accountId > 0 && $password !== '' && (strlen($password) < 8 || strlen($password) > 1024))) {
                respond(['error' => 'Set a password of at least 8 characters.'], 422);
            }
            $pdo->beginTransaction();
            try {
                $activeAdminIds = lockActiveAdminIds($pdo);
                if ($accountId === 0) {
                    $statement = $pdo->prepare(
                        'INSERT INTO users (full_name, username, email, mobile, address, password_hash, role)
                         VALUES (?, ?, ?, ?, ?, ?, ?)'
                    );
                    $statement->execute([
                        $fullName, $username, $email, $mobile, $address,
                        password_hash($password, PASSWORD_DEFAULT), $role,
                    ]);
                } else {
                    $statement = $pdo->prepare(
                        'SELECT id, role, is_active FROM users WHERE id = ? FOR UPDATE'
                    );
                    $statement->execute([$accountId]);
                    $existingUser = $statement->fetch();
                    if (!$existingUser) {
                        $pdo->rollBack();
                        respond(['error' => 'Account not found.'], 404);
                    }
                    if ((int)$existingUser['id'] === (int)$admin['id'] && $role !== $existingUser['role']) {
                        $pdo->rollBack();
                        respond(['error' => 'You cannot change your own account role.'], 403);
                    }
                    if ($existingUser['role'] === 'admin' && (int)$existingUser['is_active'] === 1 &&
                        $role !== 'admin') {
                        requireAnotherActiveAdmin($pdo, $activeAdminIds, (int)$existingUser['id']);
                    }
                    if ($password === '') {
                        $statement = $pdo->prepare(
                            'UPDATE users SET full_name = ?, username = ?, email = ?, mobile = ?, address = ?, role = ?
                             WHERE id = ?'
                        );
                        $statement->execute([
                            $fullName, $username, $email, $mobile, $address, $role, $accountId,
                        ]);
                    } else {
                        $statement = $pdo->prepare(
                            'UPDATE users SET full_name = ?, username = ?, email = ?, mobile = ?, address = ?, role = ?, password_hash = ?
                             WHERE id = ?'
                        );
                        $statement->execute([
                            $fullName, $username, $email, $mobile, $address, $role,
                            password_hash($password, PASSWORD_DEFAULT), $accountId,
                        ]);
                    }
                }
                $pdo->commit();
            } catch (PDOException $exception) {
                if ($pdo->inTransaction()) {
                    $pdo->rollBack();
                }
                if ($exception->getCode() === '23000') {
                    respond(['error' => 'That username or email is already in use.'], 409);
                }
                throw $exception;
            } catch (Throwable $exception) {
                if ($pdo->inTransaction()) {
                    $pdo->rollBack();
                }
                throw $exception;
            }
            respond(['message' => $accountId === 0 ? 'Account created.' : 'Account updated.']);

        case 'admin-user-status':
            $admin = requireUser('admin');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $accountId = filter_var($_POST['id'] ?? '', FILTER_VALIDATE_INT);
            $activeValue = input('is_active', 1);
            if ($accountId === false || $accountId < 1 || !in_array($activeValue, ['0', '1'], true)) {
                respond(['error' => 'Choose a valid account status.'], 422);
            }
            if ((int)$admin['id'] === $accountId && $activeValue === '0') {
                respond(['error' => 'You cannot deactivate your own account.'], 403);
            }
            $pdo->beginTransaction();
            try {
                $activeAdminIds = lockActiveAdminIds($pdo);
                $statement = $pdo->prepare('SELECT role, is_active FROM users WHERE id = ? FOR UPDATE');
                $statement->execute([$accountId]);
                $targetUser = $statement->fetch();
                if (!$targetUser) {
                    $pdo->rollBack();
                    respond(['error' => 'Account not found.'], 404);
                }
                if ($targetUser['role'] === 'admin' && (int)$targetUser['is_active'] === 1 &&
                    $activeValue === '0') {
                    requireAnotherActiveAdmin($pdo, $activeAdminIds, $accountId);
                }
                $statement = $pdo->prepare('UPDATE users SET is_active = ? WHERE id = ?');
                $statement->execute([(int)$activeValue, $accountId]);
                $pdo->commit();
            } catch (Throwable $exception) {
                if ($pdo->inTransaction()) {
                    $pdo->rollBack();
                }
                throw $exception;
            }
            respond(['message' => $activeValue === '1' ? 'Account reactivated.' : 'Account deactivated.']);

        case 'update-profile-avatar':
            $user = requireUser();
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $avatar = $_FILES['avatar'] ?? null;
            if (!is_array($avatar) || !isset($avatar['error'], $avatar['tmp_name'], $avatar['size']) ||
                !is_int($avatar['error']) || !is_string($avatar['tmp_name']) || !is_int($avatar['size'])) {
                respond(['error' => 'The selected profile photo could not be processed.'], 422);
            }
            $uploadError = $avatar['error'];
            if ($uploadError === UPLOAD_ERR_NO_FILE) {
                respond(['error' => 'Choose a profile photo to upload.'], 422);
            }
            if ($uploadError !== UPLOAD_ERR_OK) {
                respond(['error' => 'The profile photo could not be uploaded. Check its size and try again.'], 422);
            }
            $temporaryPath = $avatar['tmp_name'];
            $fileSize = $avatar['size'];
            if ($fileSize < 1 || $fileSize > 5 * 1024 * 1024 || !is_uploaded_file($temporaryPath)) {
                respond(['error' => 'The profile photo must be smaller than or equal to 5 MB.'], 422);
            }
            $fileInfo = new finfo(FILEINFO_MIME_TYPE);
            $mimeType = $fileInfo->file($temporaryPath);
            $imageInfo = @getimagesize($temporaryPath);
            if (!in_array($mimeType, ['image/jpeg', 'image/png', 'image/webp'], true) ||
                !is_array($imageInfo) || $imageInfo['mime'] !== $mimeType) {
                respond(['error' => 'Profile photos must be valid JPEG, PNG, or WebP images.'], 422);
            }
            $imageData = file_get_contents($temporaryPath);
            if ($imageData === false) {
                throw new RuntimeException('Unable to read uploaded profile photo.');
            }
            $statement = $pdo->prepare(
                'INSERT INTO profile_images (user_id, content_type, image_data) VALUES (?, ?, ?)
                 ON DUPLICATE KEY UPDATE content_type = ?, image_data = ?, updated_at = CURRENT_TIMESTAMP'
            );
            $statement->execute([$user['id'], $mimeType, $imageData, $mimeType, $imageData]);
            respond(['message' => 'Profile photo updated.']);

        case 'profile-image':
            $user = requireUser();
            if ($method !== 'GET') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $statement = $pdo->prepare(
                'SELECT content_type, image_data FROM profile_images WHERE user_id = ?'
            );
            $statement->execute([$user['id']]);
            $image = $statement->fetch();
            if (!$image) {
                respond(['error' => 'Profile photo not found.'], 404);
            }
            if (!in_array($image['content_type'], ['image/jpeg', 'image/png', 'image/webp'], true)) {
                respond(['error' => 'Profile photo not found.'], 404);
            }
            if (is_resource($image['image_data'])) {
                $image['image_data'] = stream_get_contents($image['image_data']);
            }
            if (!is_string($image['image_data'])) {
                throw new RuntimeException('Unable to read profile image data.');
            }
            header('Content-Type: ' . $image['content_type']);
            header('Content-Length: ' . strlen($image['image_data']));
            header('Cache-Control: private, max-age=3600');
            header('X-Content-Type-Options: nosniff');
            echo $image['image_data'];
            exit;

        case 'update-profile':
            $user = requireUser();
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $fullName = input('fullname', 120);
            $username = input('username', 40);
            $mobile = input('mobile', 30);
            $email = strtolower(input('email', 190));
            $address = input('address', 255);
            if ($fullName === '' || $username === '' || $mobile === '' || $address === '' || !filter_var($email, FILTER_VALIDATE_EMAIL)) {
                respond(['error' => 'Enter a valid name, username, mobile number, email, and address.'], 422);
            }
            $statement = $pdo->prepare('UPDATE users SET full_name = ?, username = ?, mobile = ?, email = ?, address = ? WHERE id = ?');
            try {
                $statement->execute([$fullName, $username, $mobile, $email, $address, $user['id']]);
            } catch (PDOException $exception) {
                if ($exception->getCode() === '23000') {
                    respond(['error' => 'That username or email is already in use.'], 409);
                }
                throw $exception;
            }
            $_SESSION['user'] = array_merge($user, [
                'full_name' => $fullName,
                'username' => $username,
                'mobile' => $mobile,
                'email' => $email,
                'address' => $address,
            ]);
            respond(['message' => 'Profile saved.']);

        case 'change-password':
            $user = requireUser();
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $currentPassword = (string)($_POST['current'] ?? '');
            $newPassword = (string)($_POST['new'] ?? '');
            $statement = $pdo->prepare('SELECT password_hash FROM users WHERE id = ?');
            $statement->execute([$user['id']]);
            $passwordHash = $statement->fetchColumn();
            if (!$passwordHash || !password_verify($currentPassword, $passwordHash) || strlen($newPassword) < 8 || strlen($newPassword) > 1024) {
                respond(['error' => 'Current password is incorrect or the new password is shorter than 8 characters.'], 422);
            }
            $statement = $pdo->prepare('UPDATE users SET password_hash = ? WHERE id = ?');
            $statement->execute([password_hash($newPassword, PASSWORD_DEFAULT), $user['id']]);
            respond(['message' => 'Password updated.']);

        case 'user-preferences':
            $user = requireUser('resident');
            ensureUserPreferencesTable($pdo);
            $preferenceFields = ['report_updates', 'announcement_updates', 'activity_updates'];
            if ($method === 'GET') {
                $statement = $pdo->prepare(
                    'SELECT report_updates, announcement_updates, activity_updates
                     FROM user_preferences WHERE user_id = ?'
                );
                $statement->execute([$user['id']]);
                $preferences = $statement->fetch() ?: array_fill_keys($preferenceFields, 1);
                foreach ($preferenceFields as $field) {
                    $preferences[$field] = (bool)$preferences[$field];
                }
                respond(['preferences' => $preferences]);
            }
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $preferenceValues = [];
            foreach ($preferenceFields as $field) {
                $preferenceValues[] = isset($_POST[$field]) && $_POST[$field] === '1' ? 1 : 0;
            }
            $statement = $pdo->prepare(
                'INSERT INTO user_preferences (user_id, report_updates, announcement_updates, activity_updates)
                 VALUES (?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE report_updates = VALUES(report_updates),
                     announcement_updates = VALUES(announcement_updates),
                     activity_updates = VALUES(activity_updates)'
            );
            $statement->execute(array_merge([(int)$user['id']], $preferenceValues));
            respond(['message' => 'Settings saved.']);

        case 'reports':
            $user = requireUser();
            $status = trim((string)($_GET['status'] ?? ''));
            $search = trim((string)($_GET['q'] ?? ''));
            $sql = 'SELECT r.id, r.user_id, r.category, r.location, r.latitude, r.longitude, r.description, r.status, r.created_at, u.full_name, u.mobile
                    FROM reports r JOIN users u ON u.id = r.user_id WHERE 1 = 1';
            $params = [];
            if ($user['role'] !== 'admin') {
                $sql .= ' AND r.user_id = ?';
                $params[] = $user['id'];
            }
            if (in_array($status, ['Pending', 'Under Review', 'Resolved'], true)) {
                $sql .= ' AND r.status = ?';
                $params[] = $status;
            }
            if ($search !== '') {
                $sql .= ' AND (r.category LIKE ? OR r.location LIKE ? OR r.description LIKE ? OR u.full_name LIKE ?)';
                $term = '%' . $search . '%';
                array_push($params, $term, $term, $term, $term);
            }
            $sql .= ' ORDER BY r.created_at DESC';
            $statement = $pdo->prepare($sql);
            $statement->execute($params);
            respond(['reports' => attachReportImages($pdo, $statement->fetchAll())]);

        case 'report':
            $user = requireUser();
            ensureReportPhotoAnalysesTable($pdo);
            ensureReportCommentsTable($pdo);
            $statement = $pdo->prepare(
                'SELECT r.id, r.user_id, r.category, r.location, r.latitude, r.longitude, r.description, r.ai_scenario, r.ai_waste_type, r.ai_solution, r.ai_suggested_category, r.status, r.created_at, u.full_name, u.mobile
                 FROM reports r JOIN users u ON u.id = r.user_id WHERE r.id = ?'
            );
            $statement->execute([(int)($_GET['id'] ?? 0)]);
            $report = $statement->fetch();
            if (!$report || ($user['role'] !== 'admin' && (int)$report['user_id'] !== (int)$user['id'])) {
                respond(['error' => 'Report not found.'], 404);
            }
            $report = attachReportImages($pdo, [$report])[0];
            $report = attachReportPhotoAnalyses($pdo, [$report])[0];
            $commentStatement = $pdo->prepare(
                'SELECT author_name, message, created_at FROM report_comments WHERE report_id = ? ORDER BY created_at, id'
            );
            $commentStatement->execute([(int)$report['id']]);
            $report['comments'] = $commentStatement->fetchAll();
            respond(['report' => $report]);

        case 'report-image':
            $user = requireUser();
            if ($method !== 'GET') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $statement = $pdo->prepare(
                'SELECT ri.content_type, ri.image_data, r.user_id
                 FROM report_images ri JOIN reports r ON r.id = ri.report_id
                 WHERE ri.id = ?'
            );
            $statement->execute([(int)($_GET['id'] ?? 0)]);
            $image = $statement->fetch();
            if (!$image || ($user['role'] !== 'admin' && (int)$image['user_id'] !== (int)$user['id'])) {
                respond(['error' => 'Report image not found.'], 404);
            }
            if (!in_array($image['content_type'], ['image/jpeg', 'image/png', 'image/webp'], true)) {
                respond(['error' => 'Report image not found.'], 404);
            }
            if (is_resource($image['image_data'])) {
                $image['image_data'] = stream_get_contents($image['image_data']);
            }
            if (!is_string($image['image_data'])) {
                throw new RuntimeException('Unable to read report image data.');
            }
            header('Content-Type: ' . $image['content_type']);
            header('Content-Length: ' . strlen($image['image_data']));
            header('Cache-Control: private, max-age=3600');
            header('X-Content-Type-Options: nosniff');
            echo $image['image_data'];
            exit;

        case 'analyze-report-photos':
            requireUser('resident');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $photos = uploadedReportPhotos();
            if (!$photos) {
                respond(['error' => 'Select at least one photo to analyze.'], 422);
            }
            $analysis = analyzeReportPhotos($photos);
            $token = bin2hex(random_bytes(32));
            if (!isset($_SESSION['report_analyses']) || !is_array($_SESSION['report_analyses'])) {
                $_SESSION['report_analyses'] = [];
            }
            $_SESSION['report_analyses'][$token] = [
                'photo_hashes' => array_column($photos, 'hash'),
                'analysis' => $analysis,
            ];
            if (count($_SESSION['report_analyses']) > 5) {
                array_shift($_SESSION['report_analyses']);
            }
            respond(['analysis' => $analysis, 'token' => $token]);

        case 'create-report':
            $user = requireUser('resident');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $category = input('category', 80);
            $location = input('location', 255);
            $description = input('description', 5000);
            $latitude = filter_var($_POST['latitude'] ?? null, FILTER_VALIDATE_FLOAT);
            $longitude = filter_var($_POST['longitude'] ?? null, FILTER_VALIDATE_FLOAT);
            if ($category === '' || $description === '' || !isValidReportPin($location, $latitude, $longitude)) {
                respond(['error' => 'Select a map pin that the form identifies as Calero, Jose Panganiban, then complete the report.'], 422);
            }
            $photos = uploadedReportPhotos();
            $analysis = null;
            if ($photos) {
                $analysisToken = (string)($_POST['analysis_token'] ?? '');
                $savedAnalysis = $_SESSION['report_analyses'][$analysisToken] ?? null;
                if (!$savedAnalysis || $savedAnalysis['photo_hashes'] !== array_column($photos, 'hash')) {
                    respond(['error' => 'Analyze the selected photos before submitting.'], 422);
                }
                $analysis = $savedAnalysis['analysis'];
                if (!isset($analysis['photo_results']) ||
                    !is_array($analysis['photo_results']) ||
                    count($analysis['photo_results']) !== count($photos)) {
                    respond(['error' => 'The photo analysis is incomplete. Analyze the selected photos again.'], 422);
                }
                unset($_SESSION['report_analyses'][$analysisToken]);
            }

            ensureUserPreferencesTable($pdo);
            ensureReportPhotoAnalysesTable($pdo);
            $pdo->beginTransaction();
            try {
                $statement = $pdo->prepare(
                    'INSERT INTO reports (user_id, category, location, latitude, longitude, description, ai_scenario, ai_waste_type, ai_solution, ai_suggested_category)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
                );
                $statement->execute([
                    $user['id'], $category, $location, $latitude, $longitude, $description,
                    $analysis['scenario'] ?? null, $analysis['waste_type'] ?? null,
                    $analysis['solution'] ?? null, $analysis['suggested_category'] ?? null,
                ]);
                $reportId = (int)$pdo->lastInsertId();
                if ($photos) {
                    $imageStatement = $pdo->prepare(
                        'INSERT INTO report_images (report_id, content_type, image_data) VALUES (?, ?, ?)'
                    );
                    $analysisStatement = $pdo->prepare(
                        'INSERT INTO report_photo_analyses (report_id, photo_number, scenario, waste_type, solution, suggested_category)
                         VALUES (?, ?, ?, ?, ?, ?)'
                    );
                    foreach ($photos as $index => $photo) {
                        $imageStatement->bindValue(1, $reportId, PDO::PARAM_INT);
                        $imageStatement->bindValue(2, $photo['content_type']);
                        $imageStatement->bindValue(3, $photo['data'], PDO::PARAM_LOB);
                        $imageStatement->execute();

                        $photoAnalysis = $analysis['photo_results'][$index];
                        $analysisStatement->execute([
                            $reportId,
                            $index + 1,
                            $photoAnalysis['scenario'],
                            $photoAnalysis['waste_type'],
                            $photoAnalysis['solution'],
                            $photoAnalysis['suggested_category'],
                        ]);
                    }
                }
                notifyUser($pdo, (int)$user['id'], 'report_updates', 'Report submitted', 'Your report "' . $category . '" has been submitted.');
                $pdo->commit();
            } catch (Throwable $exception) {
                if ($pdo->inTransaction()) {
                    $pdo->rollBack();
                }
                throw $exception;
            }
            redirectTo('html/my-reports.html');

        case 'edit-report':
            $user = requireUser('resident');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $reportId = (int)($_POST['id'] ?? 0);
            $category = input('category', 80);
            $location = input('location', 255);
            $description = input('description', 5000);
            $latitude = filter_var($_POST['latitude'] ?? null, FILTER_VALIDATE_FLOAT);
            $longitude = filter_var($_POST['longitude'] ?? null, FILTER_VALIDATE_FLOAT);
            if ($reportId < 1 || $category === '' || $description === '' ||
                !isValidReportPin($location, $latitude, $longitude)) {
                respond(['error' => 'Complete the report and choose a map pin identified as Calero, Jose Panganiban.'], 422);
            }

            $pdo->beginTransaction();
            try {
                $statement = $pdo->prepare(
                    'SELECT id FROM reports WHERE id = ? AND user_id = ? AND status = ? FOR UPDATE'
                );
                $statement->execute([$reportId, $user['id'], 'Pending']);
                if (!$statement->fetch()) {
                    $pdo->rollBack();
                    respond(['error' => 'Only your pending reports can be edited.'], 404);
                }
                $statement = $pdo->prepare(
                    'UPDATE reports SET category = ?, location = ?, latitude = ?, longitude = ?, description = ?
                     WHERE id = ? AND user_id = ? AND status = ?'
                );
                $statement->execute([
                    $category, $location, $latitude, $longitude, $description,
                    $reportId, $user['id'], 'Pending'
                ]);
                $pdo->commit();
            } catch (Throwable $exception) {
                if ($pdo->inTransaction()) {
                    $pdo->rollBack();
                }
                throw $exception;
            }
            redirectTo('html/report-detail.html?id=' . $reportId);

        case 'update-report':
            requireUser('admin');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $status = input('status', 30);
            $reportId = (int)($_POST['id'] ?? 0);
            if (!in_array($status, ['Pending', 'Under Review', 'Resolved'], true) || $reportId < 1) {
                respond(['error' => 'Choose a valid report status.'], 422);
            }
            $statement = $pdo->prepare('UPDATE reports SET status = ? WHERE id = ?');
            $statement->execute([$status, $reportId]);
            $statement = $pdo->prepare('SELECT user_id, category FROM reports WHERE id = ?');
            $statement->execute([$reportId]);
            $report = $statement->fetch();
            if ($report) {
                ensureUserPreferencesTable($pdo);
                notifyUser($pdo, (int)$report['user_id'], 'report_updates', 'Report status updated', 'Your report "' . $report['category'] . '" is now ' . $status . '.');
            }
            redirectTo('html/admin-reports.html');

        case 'add-report-comment':
            $user = requireUser('admin');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $reportId = (int)($_POST['id'] ?? 0);
            $message = input('message', 2000);
            if ($reportId < 1 || $message === '') {
                respond(['error' => 'Enter a comment before sending it.'], 422);
            }
            ensureReportCommentsTable($pdo);
            ensureUserPreferencesTable($pdo);
            $statement = $pdo->prepare('SELECT user_id, category FROM reports WHERE id = ?');
            $statement->execute([$reportId]);
            $report = $statement->fetch();
            if (!$report) {
                respond(['error' => 'Report not found.'], 404);
            }
            $pdo->beginTransaction();
            try {
                $statement = $pdo->prepare(
                    'INSERT INTO report_comments (report_id, author_name, message) VALUES (?, ?, ?)'
                );
                $statement->execute([$reportId, $user['full_name'], $message]);
                notifyUser(
                    $pdo,
                    (int)$report['user_id'],
                    'report_updates',
                    'Admin replied to your report',
                    'An administrator commented on your report "' . $report['category'] . '": ' . $message
                );
                $pdo->commit();
            } catch (Throwable $exception) {
                if ($pdo->inTransaction()) {
                    $pdo->rollBack();
                }
                throw $exception;
            }
            $statement = $pdo->prepare(
                'SELECT author_name, message, created_at FROM report_comments WHERE report_id = ? ORDER BY created_at, id'
            );
            $statement->execute([$reportId]);
            respond([
                'message' => 'Comment sent to the resident.',
                'comments' => $statement->fetchAll()
            ]);

        case 'delete-report':
            $user = requireUser();
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $reportId = (int)($_POST['id'] ?? 0);
            if ($user['role'] === 'admin') {
                $statement = $pdo->prepare('DELETE FROM reports WHERE id = ?');
                $statement->execute([$reportId]);
            } else {
                $statement = $pdo->prepare('DELETE FROM reports WHERE id = ? AND user_id = ? AND status = ?');
                $statement->execute([$reportId, $user['id'], 'Pending']);
            }
            redirectTo($user['role'] === 'admin' ? 'html/admin-reports.html' : 'html/my-reports.html');

        case 'dashboard':
            $user = requireUser();
            ensureCleanupEventCompletionsTable($pdo);
            $ownerClause = $user['role'] === 'admin' ? '' : ' WHERE user_id = ?';
            $statement = $pdo->prepare('SELECT status, COUNT(*) AS total FROM reports' . $ownerClause . ' GROUP BY status');
            $statement->execute($ownerClause === '' ? [] : [$user['id']]);
            $counts = ['Pending' => 0, 'Under Review' => 0, 'Resolved' => 0];
            foreach ($statement->fetchAll() as $row) {
                $counts[$row['status']] = (int)$row['total'];
            }
            $reportOrder = $user['role'] === 'admin'
                ? " ORDER BY CASE r.status WHEN 'Pending' THEN 0 WHEN 'Under Review' THEN 1 ELSE 2 END, r.created_at DESC LIMIT 5"
                : ' ORDER BY r.created_at DESC LIMIT 5';
            $statement = $pdo->prepare(
                'SELECT r.id, r.category, r.location, r.status, r.created_at, u.full_name
                 FROM reports r JOIN users u ON u.id = r.user_id' .
                ($ownerClause === '' ? '' : ' WHERE r.user_id = ?') . $reportOrder
            );
            $statement->execute($ownerClause === '' ? [] : [$user['id']]);
            $reports = attachReportImages($pdo, $statement->fetchAll());
            $statement = $pdo->query('SELECT id, type, title, description, location, event_at, created_at FROM announcements WHERE is_archived = 0 AND type = "general" ORDER BY created_at DESC LIMIT 5');
            $announcements = $statement->fetchAll();
            $activityCount = (int)$pdo->query(
                'SELECT COUNT(*) FROM announcements a
                 LEFT JOIN cleanup_event_completions c ON c.announcement_id = a.id
                 WHERE a.type = "cleanup" AND a.is_archived = 0 AND a.event_at >= NOW()
                   AND c.announcement_id IS NULL'
            )->fetchColumn();
            $residentCount = 0;
            $activities = [];
            if ($user['role'] === 'admin') {
                $residentCount = (int)$pdo->query("SELECT COUNT(*) FROM users WHERE role = 'resident'")->fetchColumn();
                $activities = $pdo->query(
                    'SELECT a.id, a.title, a.location, a.event_at FROM announcements a
                     LEFT JOIN cleanup_event_completions c ON c.announcement_id = a.id
                     WHERE a.type = "cleanup" AND a.is_archived = 0 AND a.event_at >= NOW()
                       AND c.announcement_id IS NULL
                     ORDER BY a.event_at ASC LIMIT 3'
                )->fetchAll();
            }
            $joinedCount = 0;
            if ($user['role'] !== 'admin') {
                $statement = $pdo->prepare('SELECT COUNT(*) FROM activity_participants WHERE user_id = ?');
                $statement->execute([$user['id']]);
                $joinedCount = (int)$statement->fetchColumn();
            }
            $statement = $pdo->query(
                'SELECT id, waste_type, location, collection_at FROM collection_schedules
                 WHERE collection_at >= NOW() ORDER BY collection_at ASC LIMIT 3'
            );
            $schedules = $statement->fetchAll();
            respond([
                'counts' => $counts,
                'total' => array_sum($counts),
                'reports' => $reports,
                'announcements' => $announcements,
                'activity_count' => $activityCount,
                'resident_count' => $residentCount,
                'activities' => $activities,
                'joined_count' => $joinedCount,
                'schedules' => $schedules,
            ]);

        case 'announcement-image':
            $user = requireUser();
            $imageId = (int)($_GET['id'] ?? 0);
            if ($imageId < 1) {
                respond(['error' => 'A valid announcement photo is required.'], 422);
            }
            $statement = $pdo->prepare(
                'SELECT ai.content_type, ai.image_data, a.is_archived
                 FROM announcement_images ai
                 JOIN announcements a ON a.id = ai.announcement_id
                 WHERE ai.id = ?'
            );
            $statement->execute([$imageId]);
            $image = $statement->fetch();
            if (!$image || ($user['role'] !== 'admin' && (int)$image['is_archived'] === 1)) {
                respond(['error' => 'Announcement photo not found.'], 404);
            }
            if (!in_array($image['content_type'], ['image/jpeg', 'image/png', 'image/webp'], true)) {
                respond(['error' => 'Announcement photo not found.'], 404);
            }
            if (is_resource($image['image_data'])) {
                $image['image_data'] = stream_get_contents($image['image_data']);
            }
            if (!is_string($image['image_data'])) {
                throw new RuntimeException('Unable to read announcement photo data.');
            }
            header('Content-Type: ' . $image['content_type']);
            header('Content-Length: ' . strlen($image['image_data']));
            header('Cache-Control: private, max-age=3600');
            echo $image['image_data'];
            exit;

        case 'announcement':
            requireUser('admin');
            ensureCleanupEventCompletionsTable($pdo);
            $announcementId = (int)($_GET['id'] ?? 0);
            if ($announcementId < 1) {
                respond(['error' => 'A valid announcement is required.'], 422);
            }
            $statement = $pdo->prepare(
                'SELECT a.id, a.type, a.title, a.description, a.location, a.event_at, a.is_archived, a.created_at,
                        c.completed_at,
                        u.full_name AS author,
                        (SELECT COUNT(*) FROM activity_participants p WHERE p.announcement_id = a.id) AS participant_count
                 FROM announcements a JOIN users u ON u.id = a.author_id
                 LEFT JOIN cleanup_event_completions c ON c.announcement_id = a.id
                 WHERE a.id = ?'
            );
            $statement->execute([$announcementId]);
            $announcement = $statement->fetch();
            if (!$announcement) {
                respond(['error' => 'Announcement not found.'], 404);
            }
            $announcement = attachAnnouncementImages($pdo, [$announcement])[0];
            respond(['announcement' => $announcement]);

        case 'announcements':
            requireUser();
            $user = currentUser();
            $showArchived = $user['role'] === 'admin' && ($_GET['archived'] ?? '') === '1';
            $pageParam = $_GET['page'] ?? '1';
            if (!is_string($pageParam) || !ctype_digit($pageParam)) {
                respond(['error' => 'Choose a valid announcement page.'], 422);
            }
            $page = max(1, (int)$pageParam);
            $search = $_GET['q'] ?? '';
            if (!is_string($search)) {
                respond(['error' => 'Enter a valid search term.'], 422);
            }
            $search = trim($search);
            if (strlen($search) > 100) {
                respond(['error' => 'Search terms must be 100 characters or fewer.'], 422);
            }
            $filter =
                ' FROM announcements a
                  JOIN users u ON u.id = a.author_id
                  LEFT JOIN announcement_reads ar ON ar.announcement_id = a.id AND ar.user_id = ?
                  WHERE a.is_archived = ?';
            $params = [$user['id'], $showArchived ? 1 : 0];
            if ($user['role'] !== 'admin') {
                $filter .= ' AND a.type = ?';
                $params[] = 'general';
            } elseif (isset($_GET['type'])) {
                if (!is_string($_GET['type'])) {
                    respond(['error' => 'Choose a valid announcement type.'], 422);
                }
                $type = $_GET['type'];
                if ($type !== '') {
                    if (!in_array($type, ['general', 'cleanup'], true)) {
                        respond(['error' => 'Choose a valid announcement type.'], 422);
                    }
                    $filter .= ' AND a.type = ?';
                    $params[] = $type;
                }
            }
            if ($search !== '') {
                $filter .= ' AND (a.title LIKE ? OR a.description LIKE ? OR a.location LIKE ? OR u.full_name LIKE ?)';
                $term = '%' . $search . '%';
                array_push($params, $term, $term, $term, $term);
            }
            $statement = $pdo->prepare('SELECT COUNT(*)' . $filter);
            $statement->execute($params);
            $total = (int)$statement->fetchColumn();
            $perPage = 8;
            $totalPages = max(1, (int)ceil($total / $perPage));
            $page = min($page, $totalPages);
            $offset = ($page - 1) * $perPage;
            $statement = $pdo->prepare(
                'SELECT a.id, a.type, a.title, a.description, a.location, a.event_at, a.is_archived, a.created_at,
                        u.full_name AS author,
                        (SELECT COUNT(*) FROM activity_participants p WHERE p.announcement_id = a.id) AS participant_count,
                        IF(ar.user_id IS NULL, 0, 1) AS is_read' .
                $filter . ' ORDER BY a.created_at DESC, a.id DESC LIMIT ' . $perPage . ' OFFSET ' . $offset
            );
            $statement->execute($params);
            $announcements = attachAnnouncementImages($pdo, $statement->fetchAll());
            $unreadCount = 0;
            if ($user['role'] !== 'admin') {
                $statement = $pdo->prepare(
                    'SELECT COUNT(*)
                     FROM announcements a
                     LEFT JOIN announcement_reads ar ON ar.announcement_id = a.id AND ar.user_id = ?
                     WHERE a.is_archived = 0 AND a.type = "general" AND ar.user_id IS NULL'
                );
                $statement->execute([$user['id']]);
                $unreadCount = (int)$statement->fetchColumn();
            }
            respond([
                'announcements' => $announcements,
                'total' => $total,
                'page' => $page,
                'per_page' => $perPage,
                'total_pages' => $totalPages,
                'unread_count' => $unreadCount,
            ]);

        case 'mark-announcement-read':
            $user = requireUser('resident');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $announcementId = (int)($_POST['id'] ?? 0);
            if ($announcementId < 1) {
                respond(['error' => 'A valid announcement is required.'], 422);
            }
            $statement = $pdo->prepare('SELECT id FROM announcements WHERE id = ? AND is_archived = 0');
            $statement->execute([$announcementId]);
            if (!$statement->fetchColumn()) {
                respond(['error' => 'Announcement not found.'], 404);
            }
            $statement = $pdo->prepare(
                'INSERT IGNORE INTO announcement_reads (user_id, announcement_id) VALUES (?, ?)'
            );
            $statement->execute([$user['id'], $announcementId]);
            respond(['message' => 'Announcement marked as read.']);

        case 'create-announcement':
            $user = requireUser('admin');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            ensureUserPreferencesTable($pdo);
            $type = input('type', 20);
            if (!in_array($type, ['general', 'cleanup'], true)) {
                respond(['error' => 'Choose a valid announcement type.'], 422);
            }
            $title = input('title', 180);
            $description = input('description', 5000);
            $location = input('place', 255);
            $date = input('date', 10);
            $time = input('time', 8);
            $eventAt = null;
            if ($type === 'cleanup') {
                if ($date === '' || $time === '') {
                    respond(['error' => 'A date and time are required for a clean-up event.'], 422);
                }
                if (!isTodayOrFutureDate($date)) {
                    respond(['error' => 'Choose a valid event date that is today or later.'], 422);
                }
                $eventAt = $date . ' ' . $time . ':00';
            }
            if ($title === '' || $description === '') {
                respond(['error' => 'Title and description are required.'], 422);
            }
            $photos = uploadedAnnouncementPhotos();
            $pdo->beginTransaction();
            try {
                $statement = $pdo->prepare(
                    'INSERT INTO announcements (author_id, type, title, description, location, event_at) VALUES (?, ?, ?, ?, ?, ?)'
                );
                $statement->execute([$user['id'], $type, $title, $description, $location ?: null, $eventAt]);
                $announcementId = (int)$pdo->lastInsertId();
                if ($photos) {
                    $imageStatement = $pdo->prepare(
                        'INSERT INTO announcement_images (announcement_id, content_type, image_data) VALUES (?, ?, ?)'
                    );
                    foreach ($photos as $photo) {
                        $imageStatement->bindValue(1, $announcementId, PDO::PARAM_INT);
                        $imageStatement->bindValue(2, $photo['content_type']);
                        $imageStatement->bindValue(3, $photo['data'], PDO::PARAM_LOB);
                        $imageStatement->execute();
                    }
                }
                $preferenceColumn = $type === 'cleanup' ? 'activity_updates' : 'announcement_updates';
                $notification = $pdo->prepare(
                    "INSERT INTO notifications (user_id, title, message)
                     SELECT u.id, ?, ? FROM users u
                     LEFT JOIN user_preferences p ON p.user_id = u.id
                     WHERE u.role = 'resident' AND COALESCE(p.$preferenceColumn, 1) = 1"
                );
                $notificationTitle = $type === 'cleanup' ? 'New clean-up activity' : 'New announcement';
                $notification->execute([$notificationTitle, 'A new announcement was posted: ' . $title]);
                $pdo->commit();
            } catch (Throwable $exception) {
                if ($pdo->inTransaction()) {
                    $pdo->rollBack();
                }
                throw $exception;
            }
            redirectTo('html/admin-announcements.html?posted=' . $type);

        case 'update-announcement':
            requireUser('admin');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $announcementId = (int)($_POST['id'] ?? 0);
            $type = input('type', 20);
            $title = input('title', 180);
            $description = input('description', 5000);
            $location = input('place', 255);
            $date = input('date', 10);
            $time = input('time', 8);
            if ($announcementId < 1 || !in_array($type, ['general', 'cleanup'], true) ||
                $title === '' || $description === '') {
                respond(['error' => 'Complete the announcement details and choose a valid type.'], 422);
            }
            ensureCleanupEventCompletionsTable($pdo);
            $statement = $pdo->prepare(
                'SELECT a.type, a.event_at, c.completed_at
                 FROM announcements a
                 LEFT JOIN cleanup_event_completions c ON c.announcement_id = a.id
                 WHERE a.id = ?'
            );
            $statement->execute([$announcementId]);
            $existingAnnouncement = $statement->fetch();
            if (!$existingAnnouncement) {
                respond(['error' => 'Announcement not found.'], 404);
            }
            if ($type === 'general' && $existingAnnouncement['type'] === 'cleanup') {
                if ($existingAnnouncement['completed_at'] !== null) {
                    respond(['error' => 'A completed clean-up event cannot be changed into a general announcement.'], 409);
                }
                $statement = $pdo->prepare('SELECT COUNT(*) FROM activity_participants WHERE announcement_id = ?');
                $statement->execute([$announcementId]);
                if ((int)$statement->fetchColumn() > 0) {
                    respond(['error' => 'This clean-up event has participants and cannot be changed to a general announcement.'], 409);
                }
            }
            $eventAt = null;
            if ($type === 'cleanup') {
                $existingDate = $existingAnnouncement['event_at']
                    ? substr((string)$existingAnnouncement['event_at'], 0, 10)
                    : '';
                if ($date === '' || (!isTodayOrFutureDate($date) && $date !== $existingDate) ||
                    !preg_match('/^(?:[01]\d|2[0-3]):[0-5]\d$/', $time)) {
                    respond(['error' => 'Choose a valid event date (today or later) and time. A past event date can only be kept unchanged.'], 422);
                }
                $eventAt = $date . ' ' . $time . ':00';
            } else {
                $location = '';
            }
            $photos = uploadedAnnouncementPhotos();
            $statement = $pdo->prepare('SELECT COUNT(*) FROM announcement_images WHERE announcement_id = ?');
            $statement->execute([$announcementId]);
            if ((int)$statement->fetchColumn() + count($photos) > 5) {
                respond(['error' => 'An announcement can have up to 5 photos.'], 422);
            }
            $pdo->beginTransaction();
            try {
                $statement = $pdo->prepare(
                    'UPDATE announcements SET type = ?, title = ?, description = ?, location = ?, event_at = ? WHERE id = ?'
                );
                $statement->execute([
                    $type, $title, $description, $location ?: null, $eventAt, $announcementId
                ]);
                if ($photos) {
                    $imageStatement = $pdo->prepare(
                        'INSERT INTO announcement_images (announcement_id, content_type, image_data) VALUES (?, ?, ?)'
                    );
                    foreach ($photos as $photo) {
                        $imageStatement->bindValue(1, $announcementId, PDO::PARAM_INT);
                        $imageStatement->bindValue(2, $photo['content_type']);
                        $imageStatement->bindValue(3, $photo['data'], PDO::PARAM_LOB);
                        $imageStatement->execute();
                    }
                }
                $pdo->commit();
            } catch (Throwable $exception) {
                if ($pdo->inTransaction()) {
                    $pdo->rollBack();
                }
                throw $exception;
            }
            redirectTo('html/admin-announcement-detail.html?id=' . $announcementId . '&updated=1');

        case 'archive-announcement':
        case 'unarchive-announcement':
        case 'delete-announcement':
            requireUser('admin');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $id = (int)($_POST['id'] ?? 0);
            if ($action === 'archive-announcement') {
                $statement = $pdo->prepare('UPDATE announcements SET is_archived = 1 WHERE id = ?');
            } elseif ($action === 'unarchive-announcement') {
                $statement = $pdo->prepare('UPDATE announcements SET is_archived = 0 WHERE id = ?');
            } else {
                $statement = $pdo->prepare('DELETE FROM announcements WHERE id = ?');
            }
            $statement->execute([$id]);
            redirectTo('html/admin-announcements.html');

        case 'activities':
            $user = requireUser();
            ensureCleanupEventCompletionsTable($pdo);
            $upcomingOnly = ($_GET['upcoming'] ?? '') === '1';
            $dateFilter = $upcomingOnly
                ? ' AND a.event_at >= NOW() AND c.announcement_id IS NULL'
                : '';
            $statement = $pdo->prepare(
                'SELECT a.id, a.title, a.description, a.location, a.event_at, c.completed_at,
                        (SELECT COUNT(*) FROM activity_participants p WHERE p.announcement_id = a.id) AS participant_count,
                        EXISTS(SELECT 1 FROM activity_participants mine WHERE mine.announcement_id = a.id AND mine.user_id = ?) AS joined
                 FROM announcements a
                 LEFT JOIN cleanup_event_completions c ON c.announcement_id = a.id
                 WHERE a.type = ? AND a.is_archived = 0' . $dateFilter . ' ORDER BY a.event_at ASC'
            );
            $statement->execute([$user['id'], 'cleanup']);
            respond(['activities' => attachAnnouncementImages($pdo, $statement->fetchAll())]);

        case 'join-activity':
        case 'leave-activity':
            $user = requireUser('resident');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            ensureCleanupEventCompletionsTable($pdo);
            $activityId = (int)($_POST['id'] ?? 0);
            $statement = $pdo->prepare(
                'SELECT a.title, c.completed_at
                 FROM announcements a
                 LEFT JOIN cleanup_event_completions c ON c.announcement_id = a.id
                 WHERE a.id = ? AND a.type = ? AND a.is_archived = 0'
            );
            $statement->execute([$activityId, 'cleanup']);
            $activity = $statement->fetch();
            if (!$activity) {
                respond(['error' => 'Activity not found.'], 404);
            }
            if ($activity['completed_at'] !== null) {
                respond(['error' => 'This clean-up event has been completed.'], 409);
            }
            if ($action === 'join-activity') {
                $statement = $pdo->prepare('INSERT IGNORE INTO activity_participants (announcement_id, user_id) VALUES (?, ?)');
                $statement->execute([$activityId, $user['id']]);
                if ($statement->rowCount() > 0) {
                    ensureUserPreferencesTable($pdo);
                    notifyUser($pdo, (int)$user['id'], 'activity_updates', 'Joined clean-up activity', 'You joined "' . $activity['title'] . '".');
                }
            } else {
                $statement = $pdo->prepare('DELETE FROM activity_participants WHERE announcement_id = ? AND user_id = ?');
                $statement->execute([$activityId, $user['id']]);
            }
            redirectTo($action === 'join-activity' ? 'html/cleanup-activities.html' : 'html/cleanup-joined.html');

        case 'complete-cleanup-event':
            $user = requireUser('admin');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $announcementId = (int)($_POST['id'] ?? 0);
            if ($announcementId < 1) {
                respond(['error' => 'A valid clean-up event is required.'], 422);
            }
            ensureCleanupEventCompletionsTable($pdo);
            ensureUserPreferencesTable($pdo);
            $pdo->beginTransaction();
            try {
                $statement = $pdo->prepare('SELECT type, title FROM announcements WHERE id = ? FOR UPDATE');
                $statement->execute([$announcementId]);
                $event = $statement->fetch();
                if (!$event) {
                    $pdo->rollBack();
                    respond(['error' => 'Clean-up event not found.'], 404);
                }
                if ($event['type'] !== 'cleanup') {
                    $pdo->rollBack();
                    respond(['error' => 'Only clean-up events can be marked completed.'], 422);
                }

                $statement = $pdo->prepare(
                    'INSERT IGNORE INTO cleanup_event_completions (announcement_id) VALUES (?)'
                );
                $statement->execute([$announcementId]);
                if ($statement->rowCount() > 0) {
                    $notification = $pdo->prepare(
                        'INSERT INTO notifications (user_id, title, message)
                         SELECT p.user_id, ?, ?
                         FROM activity_participants p
                        LEFT JOIN user_preferences up ON up.user_id = p.user_id
                        WHERE p.announcement_id = ? AND COALESCE(up.activity_updates, 1) = 1'
                    );
                    $notification->execute([
                        'Clean-up event completed',
                        'The clean-up event "' . $event['title'] . '" has been marked complete. Thank you for taking part.',
                        $announcementId,
                    ]);
                }
                $pdo->commit();
            } catch (Throwable $exception) {
                if ($pdo->inTransaction()) {
                    $pdo->rollBack();
                }
                throw $exception;
            }
            redirectTo('html/admin-announcement-detail.html?id=' . $announcementId . '&completed=1');

        case 'schedules':
            requireUser();
            if (($_GET['future'] ?? '') === '1') {
                $timezone = new DateTimeZone('Asia/Manila');
                $now = new DateTimeImmutable('now', $timezone);
                $statement = $pdo->prepare(
                    'SELECT id, waste_type, location, collection_at FROM collection_schedules WHERE collection_at >= ? ORDER BY collection_at ASC'
                );
                $statement->execute([$now->format('Y-m-d H:i:s')]);
            } else {
                $statement = $pdo->query('SELECT id, waste_type, location, collection_at FROM collection_schedules ORDER BY collection_at ASC');
            }
            respond(['schedules' => $statement->fetchAll()]);

        case 'create-schedule':
            $user = requireUser('admin');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $wasteType = input('type', 80);
            $location = input('place', 255);
            $date = input('date', 10);
            $time = input('time', 8);
            if ($wasteType === '' || $location === '' || $date === '' || $time === '') {
                respond(['error' => 'Complete all collection schedule fields.'], 422);
            }
            if (!isTodayOrFutureDate($date)) {
                respond(['error' => 'Choose a valid collection date that is today or later.'], 422);
            }
            $statement = $pdo->prepare(
                'INSERT INTO collection_schedules (waste_type, location, collection_at, created_by) VALUES (?, ?, ?, ?)'
            );
            $statement->execute([$wasteType, $location, $date . ' ' . $time . ':00', $user['id']]);
            redirectTo('html/admin-schedule.html');

        case 'delete-schedule':
            requireUser('admin');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $statement = $pdo->prepare('DELETE FROM collection_schedules WHERE id = ?');
            $statement->execute([(int)($_POST['id'] ?? 0)]);
            redirectTo('html/admin-schedule.html');

        case 'notifications':
            $user = requireUser('resident');
            $statement = $pdo->prepare('SELECT id, title, message, read_at, created_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 100');
            $statement->execute([$user['id']]);
            $unreadStatement = $pdo->prepare('SELECT COUNT(*) FROM notifications WHERE user_id = ? AND read_at IS NULL');
            $unreadStatement->execute([$user['id']]);
            respond([
                'notifications' => $statement->fetchAll(),
                'unread_count' => (int)$unreadStatement->fetchColumn()
            ]);

        case 'mark-notification-read':
            $user = requireUser('resident');
            if ($method !== 'POST') {
                respond(['error' => 'Method not allowed.'], 405);
            }
            $notificationId = (int)($_POST['id'] ?? 0);
            if ($notificationId < 1) {
                respond(['error' => 'A valid notification is required.'], 422);
            }
            $statement = $pdo->prepare('SELECT id FROM notifications WHERE id = ? AND user_id = ?');
            $statement->execute([$notificationId, $user['id']]);
            if (!$statement->fetchColumn()) {
                respond(['error' => 'Notification not found.'], 404);
            }
            $statement = $pdo->prepare(
                'UPDATE notifications SET read_at = COALESCE(read_at, CURRENT_TIMESTAMP) WHERE id = ? AND user_id = ?'
            );
            $statement->execute([$notificationId, $user['id']]);
            respond(['message' => 'Notification marked as read.']);

        default:
            respond(['error' => 'Unknown action.'], 404);
    }
} catch (Throwable $exception) {
    error_log('Kalinisan API error: ' . $exception->getMessage());
    respond(['error' => 'The request could not be completed. Please try again.'], 500);
}
