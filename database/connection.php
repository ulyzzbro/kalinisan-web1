<?php
declare(strict_types=1);

$host = getenv('KALINISAN_DB_HOST') ?: '127.0.0.1';
$database = getenv('KALINISAN_DB_NAME') ?: 'kalinisan';
$username = getenv('KALINISAN_DB_USER') ?: 'root';
$password = getenv('KALINISAN_DB_PASSWORD') ?: '';

$dsn = sprintf('mysql:host=%s;dbname=%s;charset=utf8mb4', $host, $database);

try {
    $pdo = new PDO($dsn, $username, $password, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES => false,
    ]);
} catch (PDOException $exception) {
    error_log('Kalinisan database connection failed: ' . $exception->getMessage());
    http_response_code(500);
    exit('Database connection failed. Check the database settings and try again.');
}
