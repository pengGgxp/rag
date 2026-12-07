"""OSS V2 adapter. Vendor exceptions and signed URLs must never reach clients/logs."""
from datetime import datetime, timedelta, timezone
from tempfile import TemporaryFile

import alibabacloud_oss_v2 as oss
from fastapi import HTTPException

from app.identity.site_auth import reveal


class RangeMissing(Exception):
    """列举之后对象已消失（HTTP 404）；属正常竞态，调用方应跳过该条。"""


class RangeChanged(Exception):
    """``If-Match`` 前置条件失败（HTTP 412）；列举版本已过期，调用方应丢弃本轮结果。"""


def _as_list(value):
    """把 SDK 可能给出的单对象、单元素或列表统一成列表。

    OSS/COS 的列目录结果在只有一个元素时可能返回单个模型对象而不是列表，
    这里收敛成一种形态，避免调用方重复判断。

    Args:
        value: SDK 返回的 ``contents``/``common_prefixes`` 或 ``None``。

    Returns:
        元素列表；``None`` 返回空列表。
    """
    if value is None:
        return []
    return list(value) if isinstance(value, (list, tuple)) else [value]


class OssStorage:
    conditional_create = True
    def __init__(self, settings):
        if not settings or not settings.encrypted_secret_id or not settings.encrypted_secret_key:
            raise HTTPException(503, "文件存储尚未配置，请联系站点管理员")
        self.bucket, self.region = settings.bucket, settings.region
        config = oss.config.load_default()
        config.region = self.region
        config.endpoint = f"https://oss-{self.region}.aliyuncs.com"
        config.credentials_provider = oss.credentials.StaticCredentialsProvider(
            reveal(settings.encrypted_secret_id), reveal(settings.encrypted_secret_key))
        self.credentials = config.credentials_provider
        config.connect_timeout, config.readwrite_timeout = 10, 60
        self.sdk = oss.Client(config)

    def _request(self, operation, request):
        try:
            return getattr(self.sdk, operation)(request)
        except Exception as error:
            while isinstance(error, oss.exceptions.OperationError):
                error = error.unwrap()
            if (isinstance(error, oss.exceptions.ServiceError) and error.status_code == 404
                    and operation in ("head_object", "abort_multipart_upload")):
                return None
            if isinstance(error, oss.exceptions.ServiceError) and error.status_code in (409, 412):
                raise HTTPException(409, "文件已变化或目标已存在，请刷新后重试") from None
            raise HTTPException(503, "对象存储请求失败，请检查连接或权限后重试") from None

    def put(self, key, stream, content_type="application/octet-stream", *, create=False):
        return self._request("put_object", oss.PutObjectRequest(
            bucket=self.bucket, key=key, body=stream, content_type=content_type, forbid_overwrite=create))

    def download(self, key):
        return self._download(oss.GetObjectRequest(bucket=self.bucket, key=key))

    def _download(self, request):
        output, body = TemporaryFile(), None
        try:
            body = self._request("get_object", request).body
            for chunk in body.iter_bytes(chunk_size=1024 * 1024):
                output.write(chunk)
            output.seek(0)
            return output
        except Exception:
            output.close()
            raise HTTPException(503, "文件读取失败，请稍后重试") from None
        finally:
            if body is not None:
                body.close()

    def download_range(self, key, start, end):
        return self._download(oss.GetObjectRequest(bucket=self.bucket,
            key=key, range_header=f"bytes={start}-{end}"))

    def get_range(self, key, start, end, *, etag=None):
        """条件读取一段对象正文，供清单发现绑定列举版本。

        热路径只走带 ``If-Match`` 的 GET，不额外 HEAD；命中条件时返回的字节
        与 ``etag`` 对应的对象版本一致，展开读取时每个分片都携带同一 ETag，
        因此中途被覆盖会得到 412，而不是拼出跨版本的前言。

        Args:
            key: 对象键。
            start: 起始字节偏移（含）。
            end: 结束字节偏移（含）。
            etag: 列举结果中的 ETag；为空时退化为普通 Range GET。

        Returns:
            该区间正文 ``bytes``。

        Raises:
            RangeMissing: 对象已不存在（404）。
            RangeChanged: ETag 不匹配（412）。
            HTTPException: 其他对象存储故障统一映射为 503。
        """
        try:
            result = self.sdk.get_object(oss.GetObjectRequest(bucket=self.bucket, key=key,
                range_header=f"bytes={start}-{end}", if_match=etag))
        except Exception as error:
            while isinstance(error, oss.exceptions.OperationError):
                error = error.unwrap()
            if isinstance(error, oss.exceptions.ServiceError) and error.status_code == 404:
                code = str(getattr(error, "code", "") or "")
                if code and code.casefold() not in ("nosuchkey", "nosuchobject", "nosuchversion"):
                    # 桶被删除、权限变化等 404 是故障，不是对象消失；不能装成空目录。
                    raise HTTPException(503,
                        "对象存储请求失败，请检查连接或权限后重试") from None
                raise RangeMissing() from None
            if isinstance(error, oss.exceptions.ServiceError) and error.status_code == 412:
                raise RangeChanged() from None
            raise HTTPException(503, "对象存储请求失败，请检查连接或权限后重试") from None
        if result is None or result.body is None:
            raise RangeMissing()
        body = result.body
        try:
            data = body.read()
        finally:
            body.close()
        if data is None:
            raise RangeMissing()
        return data

    def head(self, key):
        result = self._request("head_object", oss.HeadObjectRequest(bucket=self.bucket, key=key))
        return None if result is None else {"Content-Length": result.content_length,
            "Content-Type": result.content_type, "ETag": result.etag,
            "CRC64": result.hash_crc64, "Last-Modified": str(result.last_modified), "Type": getattr(result, "object_type", "")}

    def delete(self, key):
        self._request("delete_object", oss.DeleteObjectRequest(bucket=self.bucket, key=key))

    def copy(self, source, target, *, etag=None, create=False):
        return self._request("copy_object", oss.CopyObjectRequest(
            bucket=self.bucket, key=target, source_bucket=self.bucket,
            source_key=source, if_match=etag, forbid_overwrite=create))

    def begin(self, key, content_type):
        return self._request("initiate_multipart_upload", oss.InitiateMultipartUploadRequest(
            bucket=self.bucket, key=key, content_type=content_type)).upload_id

    def parts(self, key, upload_id):
        marker, parts = 0, []
        while True:
            result = self._request("list_parts", oss.ListPartsRequest(bucket=self.bucket,
                key=key, upload_id=upload_id, max_parts=1000, part_number_marker=marker))
            parts.extend({"PartNumber": p.part_number, "Size": p.size, "ETag": p.etag} for p in result.parts or [])
            if not result.is_truncated:
                return parts
            marker = result.next_part_number_marker

    def upload_part(self, key, upload_id, number, body):
        return self._request("upload_part", oss.UploadPartRequest(bucket=self.bucket, key=key,
            upload_id=upload_id, part_number=number, body=body)).etag

    def complete(self, key, upload_id, parts):
        return self._request("complete_multipart_upload", oss.CompleteMultipartUploadRequest(
            bucket=self.bucket, key=key, upload_id=upload_id,
            complete_multipart_upload=oss.CompleteMultipartUpload(parts=[
                oss.Part(part_number=p["PartNumber"], etag=p["ETag"]) for p in parts])))

    def abort(self, key, upload_id):
        self._request("abort_multipart_upload", oss.AbortMultipartUploadRequest(
            bucket=self.bucket, key=key, upload_id=upload_id))

    def _presign(self, request, seconds):
        try:
            return self.sdk.presign(request, expires=timedelta(seconds=seconds)).url
        except Exception:
            raise HTTPException(503, "文件链接生成失败，请稍后重试") from None

    def part_url(self, key, upload_id, number, size):
        url = self._presign(oss.UploadPartRequest(bucket=self.bucket, key=key,
            upload_id=upload_id, part_number=number, content_length=size), 900)
        # V2 1.4.1 does not propagate Config.additional_headers to SigningContext.
        # Re-sign through the public SDK signer to bind the exact browser body size.
        try:
            request = oss.types.HttpRequest("PUT", url, headers={"Content-Length": str(size)})
            context = oss.types.SigningContext(product="oss", region=self.region, bucket=self.bucket,
                key=key, request=request, credentials=self.credentials.get_credentials(),
                additional_headers={"content-length"})
            context.auth_method_query = True
            context.expiration_time = datetime.now(timezone.utc) + timedelta(seconds=900)
            oss.signer.SignerV4().sign(context)
            return request.url
        except Exception:
            raise HTTPException(503, "上传链接生成失败，请稍后重试") from None

    def read_url(self, key, seconds=3600, inline=False):
        return self._presign(oss.GetObjectRequest(bucket=self.bucket, key=key,
            response_content_disposition="inline" if inline else None), seconds)

    def iter_objects(self, prefix=None, stats=None):
        """递归列举对象；``stats`` 给出时只累加页数与对象数，不记录键。

        Args:
            prefix: 对象键前缀；为空表示整个桶。
            stats: 可选的计数字典；会累加 ``list_pages`` 与 ``list_objects``。

        Yields:
            含 ``Key``/``Size``/``Type``/``ETag``/``LastModified`` 的字典，
            ``Type`` 优先取 SDK 的 ``object_type``（符号链接判断依赖它）。
        """
        token = None
        while True:
            result = self._request("list_objects_v2", oss.ListObjectsV2Request(
                bucket=self.bucket, max_keys=1000, continuation_token=token, prefix=prefix))
            if stats is not None:
                stats["list_pages"] = stats.get("list_pages", 0) + 1
            for item in result.contents or []:
                if stats is not None:
                    stats["list_objects"] = stats.get("list_objects", 0) + 1
                yield {"Key": item.key, "Size": item.size,
                    "Type": getattr(item, "object_type", "") or getattr(item, "type", ""),
                    "ETag": item.etag,
                    "LastModified": item.last_modified.isoformat() if item.last_modified else None}
            if not result.is_truncated:
                return
            token = result.next_continuation_token

    def list_page(self, prefix, *, delimiter="/", token=None, max_keys=1000):
        """单层列出一页对象与子目录前缀，只发一次 ListObjectsV2。

        Args:
            prefix: 已规范化的对象前缀，目录层级以斜杠结尾。
            delimiter: 用来折叠子目录的分隔符，缺省按单层目录浏览。
            token: 上一页返回的续传标记；为空表示第一页。
            max_keys: 本次最多返回的对象数（1-1000）。

        Returns:
            含 ``objects``（键、大小、ETag、修改时间）、``directories``（子目录前缀）、
            ``truncated`` 与 ``next_token`` 的字典；不额外发起 HEAD 请求。

        Raises:
            HTTPException: 对象存储请求失败时由 ``_request`` 统一映射为 503/409。
        """
        result = self._request("list_objects_v2", oss.ListObjectsV2Request(
            bucket=self.bucket, prefix=prefix, delimiter=delimiter,
            max_keys=max_keys, continuation_token=token))
        contents = _as_list(result.contents)
        common = _as_list(result.common_prefixes)
        return {
            "objects": [{"Key": item.key, "Size": item.size,
                         "Type": getattr(item, "object_type", "") or getattr(item, "type", ""),
                         "ETag": item.etag,
                         "LastModified": item.last_modified.isoformat() if item.last_modified else None}
                        for item in contents],
            "directories": [item.prefix for item in common if item.prefix],
            "truncated": bool(result.is_truncated),
            "next_token": result.next_continuation_token if result.is_truncated else None,
        }

    def incomplete_uploads(self, prefix=None):
        key_marker = upload_marker = None
        while True:
            result = self._request("list_multipart_uploads", oss.ListMultipartUploadsRequest(
                bucket=self.bucket, max_uploads=1000, key_marker=key_marker,
                upload_id_marker=upload_marker, prefix=prefix))
            for item in result.uploads or []:
                yield {"Key": item.key, "UploadId": item.upload_id,
                    "Initiated": item.initiated.isoformat() if item.initiated else None}
            if not result.is_truncated:
                return
            key_marker, upload_marker = result.next_key_marker, result.next_upload_id_marker
